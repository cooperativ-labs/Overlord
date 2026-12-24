import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { configureBackend, isHttpUrl } from '../src/backend-config.ts';

function tempConfigPath(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), 'overlord-backend-config-')), 'overlord.toml');
}

function scriptedPrompt(answers: string[]) {
  const asked: string[] = [];
  return {
    asked,
    prompt: async ({ message, defaultValue }: { message: string; defaultValue?: string }) => {
      asked.push(message);
      return answers.shift() || defaultValue || '';
    }
  };
}

const presentation = { nonInteractiveMessage: 'needs a TTY' };

test('isHttpUrl accepts http(s) only', () => {
  assert.equal(isHttpUrl('https://x.test'), true);
  assert.equal(isHttpUrl(' http://localhost:3000 '), true);
  assert.equal(isHttpUrl('ftp://x.test'), false);
  assert.equal(isHttpUrl('x.test'), false);
});

test('interactive local backend runs the pre-URL hook and writes the config', async () => {
  const targetPath = tempConfigPath();
  const { prompt } = scriptedPrompt(['local', 'http://localhost:4100']);
  const events: string[] = [];
  const result = await configureBackend({
    interactive: true,
    targetPath,
    prompt,
    presentation: {
      ...presentation,
      intro: () => events.push('intro'),
      beforeLocalUrl: async () => void events.push('desktop'),
      onConfigured: r => events.push(`done:${r.mode}`)
    }
  });
  assert.deepEqual(result, { configPath: targetPath, mode: 'local', url: 'http://localhost:4100' });
  assert.deepEqual(events, ['intro', 'desktop', 'done:local']);
  assert.match(readFileSync(targetPath, 'utf8'), /localhost:4100/);
});

test('interactive cloud backend with a valid URL', async () => {
  const targetPath = tempConfigPath();
  const { prompt, asked } = scriptedPrompt(['cloud', 'https://cloud.example.test']);
  const result = await configureBackend({ interactive: true, targetPath, prompt, presentation });
  assert.equal(result.mode, 'cloud');
  assert.equal(result.url, 'https://cloud.example.test');
  assert.deepEqual(asked, ['Backend type (local/cloud)', 'Cloud backend URL']);
});

test('interactive flow rejects an invalid URL, a missing cloud URL and an unknown type', async () => {
  const targetPath = tempConfigPath();
  await assert.rejects(
    configureBackend({
      interactive: true,
      targetPath,
      prompt: scriptedPrompt(['cloud', 'cloud.example.test']).prompt,
      presentation
    }),
    /Cloud backend must be an http:\/\/ or https:\/\/ URL/
  );
  await assert.rejects(
    configureBackend({
      interactive: true,
      targetPath,
      prompt: scriptedPrompt(['local', 'localhost:3000']).prompt,
      presentation
    }),
    /Local backend must be an http:\/\/ or https:\/\/ URL/
  );
  await assert.rejects(
    configureBackend({
      interactive: true,
      targetPath,
      prompt: scriptedPrompt(['cloud', '']).prompt,
      presentation
    }),
    /Cloud backend URL is required/
  );
  await assert.rejects(
    configureBackend({
      interactive: true,
      targetPath,
      prompt: scriptedPrompt(['mars']).prompt,
      presentation
    }),
    /must be `local` or `cloud`/
  );
});

test('non-interactive arguments: local default, local url, cloud url, invalid input', async () => {
  const targetPath = tempConfigPath();
  const local = await configureBackend({
    interactive: false,
    targetPath,
    args: { target: 'local' }
  });
  assert.equal(local.mode, 'local');
  const custom = await configureBackend({
    interactive: false,
    targetPath,
    args: { target: 'local', url: ' http://127.0.0.1:9 ' }
  });
  assert.equal(custom.url, 'http://127.0.0.1:9');
  const cloud = await configureBackend({
    interactive: false,
    targetPath,
    args: { target: 'cloud', url: 'https://c.example.test' }
  });
  assert.deepEqual(cloud, { configPath: targetPath, mode: 'cloud', url: 'https://c.example.test' });

  await assert.rejects(
    configureBackend({ interactive: false, targetPath, args: { target: 'cloud' } }),
    /Cloud backend URL is required/
  );
  await assert.rejects(
    configureBackend({ interactive: false, targetPath, args: { target: 'cloud', url: 'nope' } }),
    /Cloud backend must be/
  );
  await assert.rejects(
    configureBackend({ interactive: false, targetPath, args: { target: 'mars' } }),
    /Usage: ovld config set/
  );
});

const USER_CONFIG = `# my notes
instance_name = "Desk"
backend_mode = "cloud"
backend_url = "https://old.example.test"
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

function withBackend(mode: string, url: string): string {
  return USER_CONFIG.replace('"cloud"', `"${mode}"`).replace('https://old.example.test', url);
}

test('the setup prompts change only the backend in an existing overlord.toml', async () => {
  const targetPath = tempConfigPath();
  writeFileSync(targetPath, USER_CONFIG);
  await configureBackend({
    interactive: true,
    targetPath,
    prompt: scriptedPrompt(['local', 'http://localhost:4100']).prompt,
    presentation
  });
  assert.equal(readFileSync(targetPath, 'utf8'), withBackend('local', 'http://localhost:4100'));
});

test('setup refuses a file that is not valid TOML before it asks anything', async () => {
  const targetPath = tempConfigPath();
  writeFileSync(targetPath, 'backend_url = "http://a\n');
  const { prompt, asked } = scriptedPrompt(['local', 'http://localhost:4100']);
  await assert.rejects(
    configureBackend({ interactive: true, targetPath, prompt, presentation }),
    (error: Error) => error.name === 'CliError' && /is not valid TOML/.test(error.message)
  );
  assert.deepEqual(asked, []);
  assert.equal(readFileSync(targetPath, 'utf8'), 'backend_url = "http://a\n');
});

function runCli(args: string[], cwd: string) {
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OVLD_HOME: cwd,
    OVERLORD_ALLOW_CONFIG_WRITE: '1'
  };
  delete env.OVERLORD_BACKEND_URL;
  delete env.OVERLORD_BACKEND_URL_DEV;
  return spawnSync(process.execPath, [path.join(cliRoot, 'bin', 'ovld.mjs'), ...args], {
    cwd,
    env,
    encoding: 'utf8'
  });
}

test('`ovld config set` and `ovld init` keep every other setting', () => {
  const targetPath = tempConfigPath();
  const cwd = path.dirname(targetPath);
  writeFileSync(targetPath, USER_CONFIG);

  const config = runCli(['config', 'set', 'cloud', 'https://new.example.test'], cwd);
  assert.equal(config.status, 0, config.stderr);
  assert.equal(readFileSync(targetPath, 'utf8'), withBackend('cloud', 'https://new.example.test'));

  const init = runCli(['init', '--json'], cwd);
  assert.equal(init.status, 0, init.stderr);
  assert.equal(readFileSync(targetPath, 'utf8'), withBackend('local', 'http://127.0.0.1:4310'));
});

test('`ovld init` fails clearly on a file that is not valid TOML', () => {
  const targetPath = tempConfigPath();
  writeFileSync(targetPath, 'nope = [\n');
  const result = runCli(['init'], path.dirname(targetPath));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /is not valid TOML/);
  assert.equal(readFileSync(targetPath, 'utf8'), 'nope = [\n');
});
