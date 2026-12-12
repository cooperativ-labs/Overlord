import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  authCredentialsPath,
  clearStoredAuthCredentialsIfMatching,
  readStoredAuthCredentials,
  writeStoredAuthCredentials
} from './local-auth-credentials.js';
import { loadEnvDefaults, parseDotenv } from './local-env-file.js';
import { parseTomlSafe, renderOverlordToml } from './local-toml.js';

const VALUES = {
  instanceName: 'A "x"',
  backendMode: 'cloud' as const,
  backendUrl: 'https://a.b',
  webHost: 'h',
  webPort: 1,
  sqlStudioEnabled: true,
  sqlStudioHost: 's',
  sqlStudioPort: 2,
  sqlStudioBinary: 'b',
  defaultAgent: 'claude'
};

test('compact overlord.toml bytes match what the desktop has always written', () => {
  assert.equal(
    renderOverlordToml(VALUES),
    '# Overlord instance configuration\ninstance_name = "A \\"x\\""\nbackend_mode = "cloud"\nbackend_url = "https://a.b"\nweb_host = "h"\nweb_port = 1\nsql_studio_enabled = true\nsql_studio_host = "s"\nsql_studio_port = 2\nsql_studio_binary = "b"\ndefault_agent = "claude"\n'
  );
});

test('documented overlord.toml keeps the CLI header, optional keys and comments', () => {
  const text = renderOverlordToml(
    { ...VALUES, databasePath: '/d', databaseUrl: 'pg://x', defaultModel: 'm' },
    { style: 'documented' }
  );
  assert.ok(text.startsWith('# Overlord local instance configuration\n'));
  assert.match(text, /^database_path = "\/d"$/m);
  assert.match(text, /^database_url = "pg:\/\/x"$/m);
  assert.match(text, /^default_model = "m"$/m);
  const bare = renderOverlordToml(VALUES, { style: 'documented' });
  assert.match(bare, /^# database_path = ""$/m);
  assert.match(bare, /^# default_model = ""$/m);
});

test('rendered TOML parses back to the same values', () => {
  const parsed = parseTomlSafe<Record<string, unknown>>(renderOverlordToml(VALUES));
  assert.equal(parsed.instance_name, 'A "x"');
  assert.equal(parsed.web_port, 1);
  assert.equal(parsed.sql_studio_enabled, true);
  assert.deepEqual(parseTomlSafe('not = [valid'), {});
});

test('parseDotenv handles quotes, export, comments and escapes', () => {
  const parsed = parseDotenv(
    ['A=1 # c', 'export B="x y"', "C='z'", 'D="l1\\nl2"', '# skip', 'E: v'].join('\n')
  );
  assert.deepEqual(parsed, { A: '1', B: 'x y', C: 'z', D: 'l1\nl2', E: 'v' });
});

test('loadEnvDefaults fills only unset keys from the profile file', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'env-'));
  writeFileSync(path.join(dir, '.env.prod'), 'ENV_TEST_A=file\nENV_TEST_B=file\n');
  writeFileSync(path.join(dir, '.env.local'), 'ENV_TEST_C=file\n');
  process.env.ENV_TEST_A = 'runtime';
  delete process.env.ENV_TEST_B;
  delete process.env.ENV_TEST_C;
  loadEnvDefaults(dir, 'production');
  assert.equal(process.env.ENV_TEST_A, 'runtime');
  assert.equal(process.env.ENV_TEST_B, 'file');
  assert.equal(process.env.ENV_TEST_C, undefined);
  delete process.env.ENV_TEST_A;
  delete process.env.ENV_TEST_B;
});

test('auth.json round-trips; desktop shape omits expiresAt, CLI shape records it', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'auth-'));
  const previous = process.env.OVLD_HOME;
  process.env.OVLD_HOME = home;
  try {
    writeStoredAuthCredentials({ type: 'session_bearer', token: 't', backendUrl: 'http://x/' });
    const desktopShape = JSON.parse(readFileSync(authCredentialsPath(), 'utf8'));
    assert.deepEqual(Object.keys(desktopShape), ['type', 'token', 'backendUrl', 'updatedAt']);
    assert.equal(desktopShape.backendUrl, 'http://x');
    assert.equal(statSync(authCredentialsPath()).mode & 0o777, 0o600);
    assert.equal(readStoredAuthCredentials()?.token, 't');

    writeStoredAuthCredentials({
      type: 'user_token',
      token: 'u',
      backendUrl: 'http://x',
      expiresAt: null
    });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(authCredentialsPath(), 'utf8'))), [
      'type',
      'token',
      'backendUrl',
      'updatedAt',
      'expiresAt'
    ]);

    clearStoredAuthCredentialsIfMatching('http://other');
    assert.ok(readStoredAuthCredentials());
    clearStoredAuthCredentialsIfMatching('http://x//');
    assert.equal(readStoredAuthCredentials(), null);
  } finally {
    if (previous === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = previous;
  }
});
