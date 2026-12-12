import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
