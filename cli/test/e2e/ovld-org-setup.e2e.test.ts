import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runOvld } from '../../../test/support/cli.ts';

/**
 * Self-contained (unlike the sibling protocol e2e suite, which assumes a
 * developer has already started a backend and logged in): this file boots
 * its own `ovld serve` against a scratch SQLite database and mints a
 * USER_TOKEN directly in that database (bypassing the better-auth login UI),
 * so `--if-needed`/zero-membership behavior can be asserted without a manual
 * login step. One case signs up for a session bearer instead, the credential
 * `ovld auth login` stores, because the two see different memberships. Gated
 * the same way as the sibling suite.
 */
const protocolE2e = process.env.OVLD_PROTOCOL_E2E === '1' ? test : test.skip;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PORT = 4327;
const BACKEND_URL = `http://127.0.0.1:${PORT}`;

let serverProcess: ChildProcess | null = null;
let sqlitePath: string;

async function waitForHealth(timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BACKEND_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Backend at ${BACKEND_URL} did not become healthy in time`);
}

/** Insert a `user` row + an active, non-workspace-scoped USER_TOKEN directly (Phase 1: user_tokens.workspace_id is nullable — coo:135). */
function mintHeadlessToken(dbPath: string, userId: string): string {
  const db = new Database(dbPath);
  try {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO "user" (id, name, email, emailVerified, image, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?)`
    ).run(userId, userId, `${userId}@overlord.local`, now, now);

    const rawToken = `out_${randomBytes(32).toString('base64url')}`;
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const tokenPrefix = rawToken.slice(0, 12);
    db.prepare(
      `INSERT INTO user_tokens (
         id, workspace_id, profile_id, workspace_user_id, label, token_prefix, token_hash,
         hash_algorithm, status, expires_at, created_at, updated_at, revision
       ) VALUES (?, NULL, ?, NULL, 'e2e', ?, ?, 'sha256', 'active', NULL, ?, ?, 1)`
    ).run(`${userId}-token`, userId, tokenPrefix, tokenHash, now, now);

    return rawToken;
  } finally {
    db.close();
  }
}

before(async () => {
  if (process.env.OVLD_PROTOCOL_E2E !== '1') return;

  const dir = mkdtempSync(path.join('/tmp', 'overlord-cli-e2e-org-setup-'));
  sqlitePath = path.join(dir, 'Overlord.sqlite');

  serverProcess = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(repoRoot, 'backend', 'index.ts')],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        OVERLORD_WEB_HOST: '127.0.0.1',
        OVERLORD_WEB_PORT: String(PORT),
        OVERLORD_SQLITE_PATH: sqlitePath,
        BETTER_AUTH_SECRET: 'test-better-auth-secret-32-chars-min',
        BETTER_AUTH_URL: BACKEND_URL
      },
      stdio: 'ignore'
    }
  );
  await waitForHealth();
});

after(async () => {
  if (!serverProcess) return;
  const child = serverProcess;
  serverProcess = null;
  if (child.exitCode !== null || child.signalCode !== null) return;

  await new Promise<void>(resolve => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timeout);
      resolve();
    });
    child.kill();
  });
});

function clientEnv(userId: string): NodeJS.ProcessEnv {
  return {
    OVERLORD_ALLOW_CONFIG_WRITE: '1',
    OVERLORD_BACKEND_URL: BACKEND_URL,
    OVERLORD_USER_TOKEN: mintHeadlessToken(sqlitePath, userId)
  };
}

/** Sign up over HTTP and return the session bearer `ovld auth login` would store. */
async function signUpForSession(userId: string): Promise<string> {
  const response = await fetch(`${BACKEND_URL}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BACKEND_URL },
    body: JSON.stringify({
      name: userId,
      email: `${userId}@overlord.local`,
      password: randomBytes(16).toString('hex')
    })
  });
  assert.equal(response.status, 200, await response.text());
  const token = response.headers.get('set-auth-token')?.trim();
  assert.ok(token, 'expected sign-up to return a session bearer');
  return token;
}

/** The organization and workspace the profile actually belongs to, read from the database. */
function readMembership(userId: string) {
  const db = new Database(sqlitePath, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT o.id AS organizationId, o.name AS organizationName,
                w.id AS workspaceId, w.slug AS workspaceSlug, w.name AS workspaceName
           FROM workspace_users wu
           JOIN workspaces w ON w.id = wu.workspace_id
           JOIN organizations o ON o.id = w.organization_id
           JOIN "user" u ON u.id = wu.profile_id
          WHERE u.email = ?`
      )
      .all(`${userId}@overlord.local`) as {
      organizationId: string;
      organizationName: string;
      workspaceId: string;
      workspaceSlug: string;
      workspaceName: string;
    }[];
  } finally {
    db.close();
  }
}

/** Onboard with `env` and check that the report matches the membership that was created. */
async function assertOnboards(
  userId: string,
  env: NodeJS.ProcessEnv,
  logoPath?: string
): Promise<void> {
  const args = [
    'org-setup',
    '--org-name',
    'E2E Org',
    '--workspace-name',
    'E2E Workspace',
    '--no-input',
    '--json'
  ];
  if (logoPath) args.push('--logo', logoPath);
  const setup = await runOvld({
    args,
    env
  });
  assert.equal(setup.exitCode, 0, setup.stderr);

  const memberships = readMembership(userId);
  assert.equal(memberships.length, 1);
  const [membership] = memberships;
  assert.equal(membership?.organizationName, 'E2E Org');
  assert.equal(membership?.workspaceName, 'E2E Workspace');
  assert.deepEqual(JSON.parse(setup.stdout), {
    organization: { id: membership?.organizationId, name: 'E2E Org' },
    workspace: {
      id: membership?.workspaceId,
      slug: membership?.workspaceSlug,
      name: 'E2E Workspace'
    },
    logoWarning: null
  });
}

protocolE2e(
  'ovld org-setup onboards a zero-membership profile into a new org + workspace',
  async () => {
    const userId = 'e2e-onboard-user';
    await assertOnboards(userId, clientEnv(userId));
  }
);

protocolE2e('ovld org-setup onboards a signed-in session with no memberships', async () => {
  const userId = 'e2e-session-user';
  await assertOnboards(userId, {
    OVERLORD_ALLOW_CONFIG_WRITE: '1',
    OVERLORD_BACKEND_URL: BACKEND_URL,
    OVERLORD_USER_TOKEN: await signUpForSession(userId)
  });
});

protocolE2e('ovld org-setup uploads a PNG logo for a signed-in session', async () => {
  const userId = 'e2e-session-logo-user';
  const logoPath = path.join(repoRoot, 'docs/src/assets/overlord-logo.png');
  await assertOnboards(
    userId,
    {
      OVERLORD_ALLOW_CONFIG_WRITE: '1',
      OVERLORD_BACKEND_URL: BACKEND_URL,
      OVERLORD_USER_TOKEN: await signUpForSession(userId)
    },
    logoPath
  );

  const db = new Database(sqlitePath, { readonly: true });
  try {
    const row = db
      .prepare(
        `SELECT o.settings_json AS settingsJson
           FROM organizations o
           JOIN workspaces w ON w.organization_id = o.id
           JOIN workspace_users wu ON wu.workspace_id = w.id
           JOIN "user" u ON u.id = wu.profile_id
          WHERE u.email = ?`
      )
      .get(`${userId}@overlord.local`) as { settingsJson: string } | undefined;
    assert.ok(row);
    assert.match(JSON.parse(row.settingsJson).logoUrl, /^\/api\/storage\/organization-images\//);
  } finally {
    db.close();
  }
});

protocolE2e('ovld org-setup --if-needed is a no-op once memberships already exist', async () => {
  const env = clientEnv('e2e-if-needed-user');

  const first = await runOvld({
    args: ['org-setup', '--org-name', 'First Org', '--no-input', '--json'],
    env
  });
  assert.equal(first.exitCode, 0, first.stderr);

  const second = await runOvld({
    args: ['org-setup', '--org-name', 'Second Org', '--no-input', '--if-needed', '--json'],
    env
  });
  assert.equal(second.exitCode, 0, second.stderr);
  const result = JSON.parse(second.stdout) as { skipped: boolean };
  assert.equal(result.skipped, true);
});

protocolE2e(
  'ovld org-setup without --if-needed errors once memberships already exist',
  async () => {
    const env = clientEnv('e2e-already-member-user');
    const first = await runOvld({
      args: ['org-setup', '--org-name', 'First Org', '--no-input', '--json'],
      env
    });
    assert.equal(first.exitCode, 0, first.stderr);

    const second = await runOvld({
      args: ['org-setup', '--org-name', 'Second Org', '--no-input', '--json'],
      env
    });
    assert.notEqual(second.exitCode, 0);
    assert.match(second.stderr, /already belong to a workspace/);
  }
);

protocolE2e('ovld org-setup --no-input fails fast on a missing --org-name', async () => {
  const env = clientEnv('e2e-missing-org-name-user');

  const result = await runOvld({ args: ['org-setup', '--no-input', '--json'], env });
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /Missing --org-name/);
});
