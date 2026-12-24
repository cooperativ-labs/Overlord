import assert from 'node:assert/strict';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'smol-toml';

import {
  assertOverlordTomlUpdatable,
  OVERLORD_TOML_DEFAULTS,
  OverlordTomlParseError,
  renderOverlordToml,
  setTomlScalar,
  updateOverlordToml
} from './local-toml.js';

function tempFile(contents?: string): string {
  const filePath = path.join(mkdtempSync(path.join(os.tmpdir(), 'local-toml-')), 'overlord.toml');
  if (contents !== undefined) writeFileSync(filePath, contents);
  return filePath;
}

const CLOUD = { backendMode: 'cloud', backendUrl: 'https://cloud.example.test' } as const;

test('an update changes only the given keys, byte for byte', () => {
  const filePath = tempFile(`# mine
instance_name = "Desk"
backend_mode = "local" # switched by the app
backend_url = 'http://127.0.0.1:4310'
database_url = "postgres://u:p@h/db"
team_color = "teal"

[agent_catalog.claude]
label = "Mine" # keep
backend_url = "not the top-level key"

[future]
since = 1979-05-27
`);
  updateOverlordToml({ filePath, values: CLOUD, newFileValues: { webPort: 9 } });
  assert.equal(
    readFileSync(filePath, 'utf8'),
    `# mine
instance_name = "Desk"
backend_mode = "cloud" # switched by the app
backend_url = "https://cloud.example.test"
database_url = "postgres://u:p@h/db"
team_color = "teal"

[agent_catalog.claude]
label = "Mine" # keep
backend_url = "not the top-level key"

[future]
since = 1979-05-27
`
  );
});

test('missing keys are added at the top level, not inside the last table', () => {
  const filePath = tempFile('# only a table\n[future]\nx = 1\n');
  updateOverlordToml({ filePath, values: CLOUD });
  const raw = readFileSync(filePath, 'utf8');
  assert.match(raw, /# only a table/);
  assert.deepEqual(parse(raw), {
    backend_mode: 'cloud',
    backend_url: CLOUD.backendUrl,
    future: { x: 1 }
  });
});

test('layouts the text edit cannot handle still keep every value', () => {
  for (const line of [
    '"backend_url" = "http://a"',
    'backend_url = """\nhttp://a"""',
    'note = """\nbackend_url = "decoy"\n"""\nbackend_url = "http://a"',
    'matrix = [\n[1, 2],\n[3]\n]\nbackend_url = "http://a"'
  ]) {
    const raw = `${line}\nbig = 9007199254740993\nratio = 1.0\nwhen = 07:32:00\n[t]\nn = [1, 2.5]\n`;
    const filePath = tempFile(raw);
    updateOverlordToml({ filePath, values: { backendUrl: CLOUD.backendUrl } });
    const read = (text: string) => parse(text, { integersAsBigInt: true });
    const after = readFileSync(filePath, 'utf8');
    assert.deepEqual({ ...read(after) }, { ...read(raw), backend_url: CLOUD.backendUrl }, line);
    assert.match(after, /ratio = 1\.0/);
    assert.match(after, /when = 07:32:00/);
  }
});

test('replacement patterns, quotes and CRLF line ends survive', () => {
  const filePath = tempFile('backend_url = "http://a"\r\nother = 1\r\n');
  updateOverlordToml({ filePath, values: { backendUrl: 'http://x/$&/$1"' } });
  assert.equal(
    readFileSync(filePath, 'utf8'),
    'backend_url = "http://x/$&/$1\\""\r\nother = 1\r\n'
  );
});

test('setTomlScalar keeps a trailing comment and ignores # inside strings', () => {
  assert.equal(
    setTomlScalar({ content: 'a = "x#y"  # z\n', key: 'a', value: '1' }),
    'a = 1  # z\n'
  );
  assert.equal(setTomlScalar({ content: 'a = "x # y"\n', key: 'a', value: '1' }), 'a = 1\n');
});

test('a missing or blank file gets the documented template', () => {
  for (const contents of [undefined, ' \n']) {
    const filePath = tempFile(contents);
    updateOverlordToml({ filePath, values: CLOUD, newFileValues: { webPort: 4999 } });
    assert.equal(
      readFileSync(filePath, 'utf8'),
      renderOverlordToml({ ...OVERLORD_TOML_DEFAULTS, ...CLOUD, webPort: 4999 })
    );
  }
});

test('a file that is not valid TOML is refused, unchanged, without quoting its content', () => {
  const broken = 'database_url = "postgres://u:hunter2@h/db\n';
  const filePath = tempFile(broken);
  for (const action of [
    () => updateOverlordToml({ filePath, values: CLOUD }),
    () => assertOverlordTomlUpdatable(filePath)
  ]) {
    assert.throws(action, (error: unknown) => {
      assert.ok(error instanceof OverlordTomlParseError);
      assert.match(error.message, /is not valid TOML \(line 1, column \d+\).*left it unchanged/);
      assert.ok(!error.message.includes('hunter2'));
      return true;
    });
  }
  assert.equal(readFileSync(filePath, 'utf8'), broken);
  assert.deepEqual(readdirSync(path.dirname(filePath)), ['overlord.toml']);
});

test('the write keeps the mode, follows a symlink and is skipped when nothing changes', () => {
  const real = tempFile('backend_url = "http://a"\n');
  chmodSync(real, 0o640);
  const link = path.join(mkdtempSync(path.join(os.tmpdir(), 'local-toml-')), 'overlord.toml');
  symlinkSync(real, link);
  updateOverlordToml({ filePath: link, values: CLOUD });
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.match(readFileSync(real, 'utf8'), /cloud\.example\.test/);
  assert.equal(statSync(real).mode & 0o777, 0o640);

  const { ino } = statSync(real);
  updateOverlordToml({ filePath: link, values: CLOUD });
  assert.equal(statSync(real).ino, ino);
});
