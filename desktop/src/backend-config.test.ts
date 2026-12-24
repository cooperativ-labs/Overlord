import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';

import { parseTomlSafe } from '../../database/src/local-toml.ts';

import {
  attemptConfigWrite,
  ensureGlobalOverlordToml,
  syncOverlordTomlForProfile
} from './backend-config.js';
import type { BackendProfile } from './backend-profiles.js';

const shellOrigin = 'http://127.0.0.1:4555';
const LOCAL = { id: 'local', label: 'Local', mode: 'local' } as BackendProfile;
const REMOTE = {
  id: 'r',
  label: 'Cloud',
  mode: 'remote',
  backendUrl: 'https://cloud.example.test'
} as BackendProfile;

const USER_CONFIG = `# my notes
instance_name = "Desk"
backend_mode = "local"
backend_url = "http://127.0.0.1:4310"
database_path = "/data/mine.sqlite"
database_url = "postgres://u:p@h/db"
default_model = "my-model"
team_color = "teal"

[agent_catalog.claude]
label = "Mine"

[[agent_catalog.claude.models]]
id = "my-model"

[future_table]
x = 1
`;

let previousHome: string | undefined;
let configPath: string;

beforeEach(() => {
  previousHome = process.env.OVLD_HOME;
  process.env.OVLD_HOME = mkdtempSync(path.join(os.tmpdir(), 'desktop-config-'));
  configPath = path.join(process.env.OVLD_HOME, 'overlord.toml');
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OVLD_HOME;
  else process.env.OVLD_HOME = previousHome;
});

const read = () => readFileSync(configPath, 'utf8');

test('switching to a remote profile and back keeps every other setting and comment', () => {
  writeFileSync(configPath, USER_CONFIG);

  syncOverlordTomlForProfile({ profile: REMOTE, shellOrigin });
  assert.equal(
    read(),
    USER_CONFIG.replace('backend_mode = "local"', 'backend_mode = "cloud"').replace(
      'http://127.0.0.1:4310',
      'https://cloud.example.test'
    )
  );

  syncOverlordTomlForProfile({ profile: LOCAL, shellOrigin });
  assert.equal(read(), USER_CONFIG.replace('http://127.0.0.1:4310', shellOrigin));
});

test('first run leaves an existing file alone and otherwise writes the documented template', () => {
  writeFileSync(configPath, USER_CONFIG);
  ensureGlobalOverlordToml({ backendUrl: shellOrigin, webPort: 4555 });
  assert.equal(read(), USER_CONFIG);

  process.env.OVLD_HOME = path.join(process.env.OVLD_HOME!, 'not-created-yet');
  configPath = path.join(process.env.OVLD_HOME, 'overlord.toml');
  ensureGlobalOverlordToml({ backendUrl: shellOrigin, webPort: 4555 });
  assert.match(read(), /# \[agent_catalog\.claude\]/);
  const parsed = parseTomlSafe<Record<string, unknown>>(read());
  assert.equal(parsed.backend_mode, 'local');
  assert.equal(parsed.backend_url, shellOrigin);
  assert.equal(parsed.web_port, 4555);
});

test('a profile sync with no file yet records the shell address', () => {
  syncOverlordTomlForProfile({ profile: REMOTE, shellOrigin });
  const parsed = parseTomlSafe<Record<string, unknown>>(read());
  assert.equal(parsed.backend_mode, 'cloud');
  assert.equal(parsed.web_host, '127.0.0.1');
  assert.equal(parsed.web_port, 4555);
});

test('a file that is not valid TOML is reported and kept, and does not stop the boot', () => {
  const broken = 'default_model = "my-model\n';
  writeFileSync(configPath, broken);
  const reports: string[] = [];
  attemptConfigWrite(
    () => syncOverlordTomlForProfile({ profile: REMOTE, shellOrigin }),
    message => reports.push(message)
  );
  assert.equal(read(), broken);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /is not valid TOML \(line 1/);
});
