import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadEnvDefaults, parseDotenv } from './local-env-file.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'env-file-')));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('parseDotenv', () => {
  const cases: [name: string, source: string, expected: Record<string, string>][] = [
    ['export prefix', 'export A=1', { A: '1' }],
    ['backtick quotes', 'A=`x "y" \'z\'`', { A: 'x "y" \'z\'' }],
    ['escapes expand in double quotes', 'A="l1\\nl2\\r"', { A: 'l1\nl2\r' }],
    ['escapes stay literal in single quotes', "A='l1\\nl2'", { A: 'l1\\nl2' }],
    ['unquoted # inside a value', 'A=a#b', { A: 'a#b' }],
    ['repeated unquoted #', 'A=a##b#', { A: 'a##b#' }],
    ['URL fragment', 'A=postgres://u:p#w@host/db', { A: 'postgres://u:p#w@host/db' }],
    ['# after a space is a comment', 'A=a #b', { A: 'a' }],
    ['# after a tab is a comment', 'A=a\t# b', { A: 'a' }],
    ['comment after a value holding #', 'A=a#b # c#d', { A: 'a#b' }],
    ['# directly after = is a comment', 'A=#b\nB=2', { A: '', B: '2' }],
    ['# after = and a space is a comment', 'A= #b', { A: '' }],
    ['# inside quotes', 'A="a #b"\nB=\'c #d\'', { A: 'a #b', B: 'c #d' }],
    ['comment after a quoted value', 'A="x" # c\nB="y"#c', { A: 'x', B: 'y' }],
    ['empty value before another key', 'A=\nB=2', { A: '', B: '2' }],
    ['CRLF line endings', 'A=a#b\r\nB=2\r\n', { A: 'a#b', B: '2' }],
    ['the last duplicate wins', 'A=1\nA=2', { A: '2' }],
    ['multiline quoted value', 'A="l1\nl2"', { A: 'l1\nl2' }]
  ];

  for (const [name, source, expected] of cases) {
    test(name, () => assert.deepEqual(parseDotenv(source), expected));
  }
});

test('loadEnvDefaults never loads skipKeys', () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, '.env.local'), 'export ENV_SKIP_A=file\nENV_SKIP_B=file\n');
  delete process.env.ENV_SKIP_A;
  delete process.env.ENV_SKIP_B;
  loadEnvDefaults(dir, 'development', { skipKeys: ['ENV_SKIP_A'] });
  assert.equal(process.env.ENV_SKIP_A, undefined);
  assert.equal(process.env.ENV_SKIP_B, 'file');
  delete process.env.ENV_SKIP_B;
});

// The wrappers run before install or build, so copy only what they may depend on
// into an empty tree and run them with plain `node`.
describe('repo env wrappers', () => {
  const root = tempDir();
  for (const file of [
    'package.json',
    'database/package.json',
    'database/src/local-env-file.ts',
    'scripts/load-repo-env.mjs',
    'scripts/with-dev-env.mjs',
    'scripts/with-prod-env.mjs',
    'scripts/with-ovld-home.mjs'
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    copyFileSync(path.join(repoRoot, file), path.join(root, file));
  }
  writeFileSync(
    path.join(root, '.env.local'),
    'export T_HASH=a#b\nT_SET=file\nT_NL="l1\\nl2"\nOVLD_HOME=dev-home\n'
  );
  writeFileSync(path.join(root, '.env.prod'), 'T_HASH=prod#1 # c\nT_SET=file\n');

  const print =
    'process.stdout.write(JSON.stringify([process.env.T_HASH, process.env.T_SET, process.env.T_NL, process.env.OVLD_HOME]))';

  function run(script: string, extra: Record<string, string> = {}): unknown[] {
    const stdout = execFileSync(
      process.execPath,
      [path.join(root, 'scripts', script), process.execPath, '-e', print],
      { env: { PATH: process.env.PATH, T_SET: 'shell', ...extra }, encoding: 'utf8' }
    );
    return JSON.parse(stdout) as unknown[];
  }

  test('with-dev-env loads .env.local and keeps already-set variables', () => {
    assert.deepEqual(run('with-dev-env.mjs'), [
      'a#b',
      'shell',
      'l1\nl2',
      path.join(root, 'dev-home')
    ]);
  });

  test('with-prod-env loads .env.prod only', () => {
    assert.deepEqual(run('with-prod-env.mjs'), ['prod#1', 'shell', null, null]);
  });

  test('with-ovld-home ignores the file OVLD_HOME and keeps a shell one', () => {
    const [hash, , , home] = run('with-ovld-home.mjs');
    assert.equal(hash, 'a#b');
    assert.match(String(home), /ovld-test-home-/);
    assert.equal(run('with-ovld-home.mjs', { OVLD_HOME: '/shell-home' })[3], '/shell-home');
  });
});
