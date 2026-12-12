import { type DatabaseClient } from '@overlord/database';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { listenForTest, routerTestApp } from '../http/test-app-fixture.ts';
import {
  conformanceAdapters,
  createConformanceDatabase,
  seedConformanceIdentities
} from '../test-helpers.ts';

import { createConnectionsRuntime } from './index.ts';
import { keyRingFromEnv } from './keyring.ts';
import {
  type ProfileConnectionProvider,
  ProfileConnections,
  ProviderCredentialError
} from './profile.ts';
import { createConnectionsRouter } from './routes.ts';

const adapters = conformanceAdapters();
const STAMP = '2026-10-04T12:00:00.000Z';
const CURRENT_KEY = randomBytes(32).toString('base64url');
const API_KEY = `everhour-secret-${randomUUID()}`;

const everhourProvider: ProfileConnectionProvider = {
  provider: 'everhour',
  serverUrl: 'https://api.everhour.com',
  credentialKind: 'api_key',
  validateApiKey: async apiKey => {
    if (apiKey === 'rejected-key') throw new ProviderCredentialError('rejected');
    if (apiKey === 'unreachable-key') throw new ProviderCredentialError('unavailable');
    return { id: '7', label: 'Everhour Operator' };
  }
};

async function seedIdentities(db: DatabaseClient) {
  await seedConformanceIdentities(db, {
    stamp: STAMP,
    profiles: ['owner', 'other', 'gone'].map(id => ({ id })),
    workspaces: [
      {
        id: 'ws',
        organizationId: 'org',
        members: [{ id: 'm1', profileId: 'owner', memberKey: 'owner-ws' }]
      }
    ]
  });
}

const profiles = (db: DatabaseClient, env: NodeJS.ProcessEnv) =>
  new ProfileConnections(db, keyRingFromEnv(env), [everhourProvider]);

for (const adapter of adapters) {
  describe(`Everhour profile connections (${adapter})`, () => {
    it('isolates explicitly supplied providers across runtime instances', async () => {
      const { db, cleanup } = await createConformanceDatabase(adapter, 'profile_providers');
      try {
        const options = {
          db,
          env: { KNOWLEDGEBASE_MCP_URL: 'off', ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: CURRENT_KEY },
          publicBaseUrl: 'https://overlord.test',
          webReturnOrigin: null
        };
        const first = createConnectionsRuntime({ ...options, providers: [everhourProvider] });
        const secondProvider = { ...everhourProvider, label: 'Second runtime' };
        const second = createConnectionsRuntime({ ...options, providers: [secondProvider] });
        const empty = createConnectionsRuntime(options);
        assert.equal(first.profiles.provider('everhour'), everhourProvider);
        assert.equal(second.profiles.provider('everhour'), secondProvider);
        assert.equal(first.profiles.available('everhour'), true);
        assert.equal(empty.profiles.provider('everhour'), null);
        assert.deepEqual(empty.profiles.providers(), []);
        assert.equal(first.profiles.provider('unknown'), null);
      } finally {
        await cleanup();
      }
    });

    it('serves profile-scoped routes on Local and never echoes or records the key', async () => {
      const { db, cleanup } = await createConformanceDatabase(adapter, 'profile_connections');
      const logged: string[] = [];
      const originals = {
        log: console.log,
        info: console.info,
        error: console.error,
        warn: console.warn
      };
      for (const method of ['log', 'info', 'error', 'warn'] as const)
        console[method] = (...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        };
      try {
        await seedIdentities(db);
        const connected = await profiles(db, {
          ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: CURRENT_KEY
        }).storeApiKey('owner', 'everhour', API_KEY, { id: '7', label: 'Everhour Operator' });
        const runtime = createConnectionsRuntime({
          providers: [everhourProvider],
          db,
          env: { ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: CURRENT_KEY },
          publicBaseUrl: 'https://backend.test',
          webReturnOrigin: null
        });
        const app = routerTestApp(app => {
          app.use(
            '/api/connections',
            createConnectionsRouter({
              cloud: () => false,
              runtime: () => runtime,
              owner: () => null,
              profile: () => 'other'
            })
          );
        });
        const server = await listenForTest(app);
        const base = `${server.baseUrl}/api/connections`;
        const bodies: string[] = [];
        const call = async (method: string, path: string, body?: unknown) => {
          const response = await fetch(`${base}${path}`, {
            method,
            headers: body ? { 'content-type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined
          });
          const text = await response.text();
          bodies.push(text);
          return { status: response.status, json: JSON.parse(text) };
        };
        try {
          // The default listing stays Cloud-only and unchanged for older clients.
          assert.equal((await call('GET', '')).json.code, 'chat_unavailable');
          const empty = await call('GET', '?scope=all');
          assert.deepEqual(empty.json.items, []);
          assert.deepEqual(
            empty.json.providers.map((p: { provider: string; available: boolean }) => [
              p.provider,
              p.available
            ]),
            [
              ['knowledgebase', false],
              ['everhour', true]
            ]
          );
          assert.equal(empty.json.providers[0].reason, 'not_offered_on_edition');
          const secret = `route-secret-${randomUUID()}`;
          const stored = await call('POST', '/api-keys', { provider: 'everhour', apiKey: secret });
          assert.equal(stored.status, 200);
          assert.equal(stored.json.state, 'connected');
          assert.equal(stored.json.scope, 'profile');
          assert.equal(stored.json.organizationId, null);
          assert.equal(stored.json.credentialKind, 'api_key');
          assert.deepEqual(stored.json.account, {
            id: '7',
            label: 'Everhour Operator',
            avatarUrl: null
          });
          assert.equal(
            (await call('POST', '/api-keys', { provider: 'everhour', apiKey: 'rejected-key' }))
              .status,
            422
          );
          assert.equal(
            (await call('POST', '/api-keys', { provider: 'everhour', apiKey: 'unreachable-key' }))
              .status,
            502
          );
          assert.equal(
            (await call('POST', '/api-keys', { provider: 'everhour', apiKey: '  ' })).status,
            400
          );
          assert.equal(
            (await call('POST', '/api-keys', { provider: 'knowledgebase', apiKey: 'x' })).status,
            404
          );
          const listed = await call('GET', '?scope=all');
          assert.deepEqual(
            listed.json.items.map((i: { id: string }) => i.id),
            [stored.json.id]
          );
          const removed = await call('DELETE', `/${stored.json.id}`);
          assert.equal(removed.json.state, 'disconnected');
          assert.equal((await call('DELETE', `/${stored.json.id}`)).status, 404);
          // Another profile's connection is invisible.
          assert.equal((await call('DELETE', `/${connected.id}`)).status, 404);

          const exposures = [
            ...bodies,
            ...logged,
            JSON.stringify(await db.all('SELECT * FROM entity_changes')),
            JSON.stringify(await db.all('SELECT * FROM outbox_messages')),
            JSON.stringify(await db.all('SELECT * FROM account_connections'))
          ].join('\n');
          for (const plaintext of [secret, API_KEY]) assert.ok(!exposures.includes(plaintext));
        } finally {
          await server.close();
        }
      } finally {
        Object.assign(console, originals);
        await cleanup();
      }
    });

    it('without any key the provider is unavailable and connecting answers 503', async () => {
      const { db, cleanup } = await createConformanceDatabase(adapter, 'profile_connections');
      try {
        await seedIdentities(db);
        const connected = await profiles(db, {
          ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: CURRENT_KEY
        }).storeApiKey('owner', 'everhour', API_KEY, { id: '7', label: 'Everhour Operator' });
        const store = profiles(db, {});
        assert.deepEqual(
          store.providers().find(p => p.provider === 'everhour'),
          {
            provider: 'everhour',
            scope: 'profile',
            credentialKind: 'api_key',
            available: false,
            reason: 'encryption_not_configured'
          }
        );
        await assert.rejects(
          store.setApiKey('other', { provider: 'everhour', apiKey: 'k' }),
          (error: unknown) => (error as { code?: string }).code === 'provider_not_ready'
        );
        // Stored metadata still lists.
        assert.deepEqual(
          (await store.list('owner')).map(item => item.id),
          [connected.id]
        );
      } finally {
        await cleanup();
      }
    });
  });
}
