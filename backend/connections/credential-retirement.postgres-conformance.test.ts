import {
  createSqliteClient,
  loadBetterSqlite3,
  migrateDatabase,
  migratePostgres,
  openSecret,
  platformKeyFromSecret,
  sealSecret
} from '@overlord/database';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { it } from 'node:test';

import {
  conformanceAdapters,
  createConformanceDatabase,
  seedConformanceIdentities
} from '../test-helpers.ts';

const VERSION = '20261211200000';
const STAMP = '2026-10-04T12:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const original = randomBytes(32);
const platformSecret = randomBytes(32).toString('base64url');

async function fixture(adapter: 'sqlite' | 'postgres') {
  if (adapter === 'postgres') {
    const { db, cleanup } = await createConformanceDatabase(adapter, 'credential_retirement', {
      stopBeforeVersion: VERSION
    });
    return { db, cleanup, migrate: () => migratePostgres(db) };
  }
  const Database = loadBetterSqlite3();
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  migrateDatabase(raw, { stopBeforeVersion: VERSION });
  return {
    db: createSqliteClient(raw),
    cleanup: () => raw.close(),
    migrate: async () => migrateDatabase(raw)
  };
}

function sealed(plaintext: string, aad: string): string {
  return sealSecret({ plaintext, aad, key: original });
}

for (const adapter of conformanceAdapters()) {
  it(`converts every legacy credential source atomically and retries safely (${adapter})`, async () => {
    const { db, cleanup, migrate } = await fixture(adapter);
    const names = [
      'GITHUB_USER_TOKEN_ENCRYPTION_KEY',
      'EVERHOUR_API_KEY_ENCRYPTION_KEY',
      'BETTER_AUTH_SECRET',
      'ACCOUNT_CONNECTIONS_ENCRYPTION_KEY'
    ];
    const savedEnv = names.map(name => process.env[name]);
    try {
      for (const name of names) delete process.env[name];
      await seedConformanceIdentities(db, {
        stamp: STAMP,
        profiles: ['github-owner', 'everhour-owner', 'workspace-owner', 'fallback-owner'].map(
          id => ({ id })
        ),
        workspaces: [
          {
            id: 'legacy-ws',
            organizationId: 'legacy-org',
            members: [{ id: 'workspace-member', profileId: 'workspace-owner', memberKey: 'member' }]
          }
        ]
      });
      const access = sealed(
        'fixture-github-access',
        'overlord:github-user-oauth:v1:github-owner:access'
      );
      const refresh = sealed(
        'fixture-github-refresh',
        'overlord:github-user-oauth:v1:github-owner:refresh'
      );
      await db.run(
        `INSERT INTO ext_github_user_connections (id, profile_id, github_user_id, github_login,
          access_token_ciphertext, refresh_token_ciphertext, last_validated_at, created_at, updated_at)
        VALUES ('github-id', 'github-owner', '42', 'fixture', ?, ?, ?, ?, ?)`,
        [access, refresh, STAMP, STAMP, STAMP]
      );
      await db.run(
        `INSERT INTO account_connections (id, owner_profile_id, provider, server_url, state,
          credential_format, credential_ciphertext, credential_key_id, created_at, updated_at)
        VALUES ('github-id', 'github-owner', 'github', 'https://github.com', 'connected',
          'github-user-oauth-v1', ?, 'github-user-env', ?, ?)`,
        [JSON.stringify({ access, refresh }), STAMP, STAMP]
      );
      await db.run(
        `INSERT INTO account_connection_authorizations (id, connection_id, state_hash, pkce_verifier_ciphertext,
          return_to, expires_at, created_at) VALUES ('attempt', 'github-id', 'fixture-state-hash', ?, 'web', ?, ?)`,
        [
          sealed(
            'fixture-verifier',
            'overlord:account-connection-authorization:v1:github-owner:-:github-id:attempt'
          ),
          FUTURE,
          STAMP
        ]
      );
      await db.run(
        `INSERT INTO ext_everhour_user_connections (id, profile_id, api_key_ciphertext,
          last_validated_at, created_at, updated_at)
        VALUES ('everhour-id', 'everhour-owner', ?, ?, ?, ?)`,
        [
          sealed(
            'fixture-everhour-personal',
            'overlord:everhour-user-key:v1:everhour-owner:api-key'
          ),
          STAMP,
          STAMP,
          STAMP
        ]
      );
      await db.run(
        `INSERT INTO account_connections (id, owner_profile_id, provider, server_url, state,
          credential_kind, credential_ciphertext, credential_key_id, created_at, updated_at)
        VALUES ('fallback-id', 'fallback-owner', 'everhour', 'https://api.everhour.com', 'connected',
          'api_key', ?, 'everhour-env', ?, ?)`,
        [
          sealed(
            '{"apiKey":"fixture-fallback"}',
            'overlord:account-connection:v1:fallback-owner:-:everhour:fallback-id'
          ),
          STAMP,
          STAMP
        ]
      );
      await db.run(
        `INSERT INTO ext_everhour_workspace_connections (id, workspace_id, api_key_secret, created_at, updated_at)
         VALUES ('workspace-id', 'legacy-ws', 'fixture-workspace', ?, ?)`,
        [STAMP, STAMP]
      );

      const ledger = () =>
        db.get('SELECT version FROM schema_migrations WHERE version = ?', [VERSION]);
      await assert.rejects(migrate, /Restore the original/);
      assert.equal(await ledger(), undefined);
      process.env.GITHUB_USER_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64url');
      await assert.rejects(migrate, /Restore the original/);
      assert.equal(await ledger(), undefined);
      process.env.GITHUB_USER_TOKEN_ENCRYPTION_KEY = original.toString('base64url');
      await assert.rejects(
        migrate,
        /Configure ACCOUNT_CONNECTIONS_ENCRYPTION_KEY or BETTER_AUTH_SECRET/
      );
      process.env.BETTER_AUTH_SECRET = platformSecret;
      await db.run("UPDATE ext_github_user_connections SET deleted_at = ? WHERE id = 'github-id'", [
        STAMP
      ]);
      await assert.rejects(migrate, /missing or revoked personal credential source/);
      await db.run(
        "UPDATE ext_github_user_connections SET deleted_at = NULL WHERE id = 'github-id'"
      );
      await assert.rejects(migrate, /Resolve ownership/);
      assert.equal(await ledger(), undefined);
      assert.equal(
        (await db.get("SELECT credential_format FROM account_connections WHERE id = 'github-id'"))
          ?.credential_format,
        'github-user-oauth-v1'
      );
      await db.run(
        `INSERT INTO ext_everhour_connection_attribution (connection_id, actor_workspace_user_id)
         VALUES ('workspace-id', 'workspace-member')`
      );

      await migrate();
      const destination = platformKeyFromSecret(platformSecret)!;
      const rows = await db.all<{
        id: string;
        owner_profile_id: string;
        provider: string;
        credential_format: string;
        credential_key_id: string;
        credential_ciphertext: string;
      }>('SELECT * FROM account_connections ORDER BY id');
      assert.equal(rows.length, 4);
      const credentials = Object.fromEntries(
        rows.map(row => {
          assert.equal(row.credential_format, 'connection-v1');
          assert.equal(row.credential_key_id, destination.id);
          const aad = `overlord:account-connection:v1:${row.owner_profile_id}:-:${row.provider}:${row.id}`;
          return [
            row.id,
            JSON.parse(
              openSecret({ envelope: row.credential_ciphertext, aad, key: destination.key })
            )
          ];
        })
      );
      assert.deepEqual(credentials, {
        'github-id': {
          accessToken: 'fixture-github-access',
          refreshToken: 'fixture-github-refresh'
        },
        'everhour-id': { apiKey: 'fixture-everhour-personal' },
        'fallback-id': { apiKey: 'fixture-fallback' },
        'workspace-id': { apiKey: 'fixture-workspace' }
      });
      const attempt = await db.get<{ pkce_verifier_ciphertext: string }>(
        "SELECT pkce_verifier_ciphertext FROM account_connection_authorizations WHERE id = 'attempt'"
      );
      assert.ok(attempt);
      assert.equal(
        openSecret({
          envelope: attempt.pkce_verifier_ciphertext,
          key: destination.key,
          aad: 'overlord:account-connection-authorization:v1:github-owner:-:github-id:attempt'
        }),
        'fixture-verifier'
      );
      await assert.rejects(
        db.exec('SELECT api_key_secret FROM ext_everhour_workspace_connections')
      );
      for (const table of [
        'ext_everhour_user_connections',
        'ext_github_user_connections',
        'ext_github_user_oauth_states'
      ])
        await assert.rejects(db.exec(`SELECT 1 FROM ${table}`));
      await assert.rejects(
        db.run(
          "UPDATE account_connections SET credential_format = 'github-user-oauth-v1' WHERE id = 'github-id'"
        )
      );
      await assert.rejects(
        db.run(
          "UPDATE account_connections SET credential_key_id = 'github-user-env' WHERE id = 'github-id'"
        )
      );
      assert.ok(await ledger());
      delete process.env.GITHUB_USER_TOKEN_ENCRYPTION_KEY;
      await migrate();
      assert.deepEqual(await db.all('SELECT * FROM account_connections ORDER BY id'), rows);
    } finally {
      for (const [index, name] of names.entries()) {
        const saved = savedEnv[index];
        if (saved === undefined) delete process.env[name];
        else process.env[name] = saved;
      }
      await cleanup();
    }
  });
}
