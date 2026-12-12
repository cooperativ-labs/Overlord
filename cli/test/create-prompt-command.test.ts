import assert from 'node:assert/strict';
import test from 'node:test';

import { runCli } from '../src/index.ts';

const warning = {
  code: 'objective_fields_swapped',
  message: 'The objective instructions and summary look swapped.'
};
const mission = { id: 'mission-1', displayId: 'local:1' };
const created = { mission, objectives: [{ id: 'objective-1', warnings: [warning] }] };
const prompted = {
  mission,
  objective: { id: 'objective-1' },
  sessionKey: 'test-key',
  warnings: [warning]
};

test('protocol create and prompt return the server warnings and prompt session key', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    calls.push(route);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)).flags, {
      '--project-id': 'project-1',
      '--objective-instructions': 'Work',
      '--objective-summary': 'Done when: the checks pass'
    });
    return Response.json(route === '/api/protocol/create' ? created : prompted);
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  t.mock.method(process.stdout, 'write', (line: string) => {
    stdout.push(line);
    return true;
  });
  t.mock.method(process.stderr, 'write', (line: string) => {
    stderr.push(line);
    return true;
  });
  for (const command of ['create', 'prompt']) {
    await runCli({
      primaryCommand: 'ovld',
      argv: [
        'protocol',
        command,
        '--project-id',
        'project-1',
        '--objective-instructions',
        'Work',
        '--objective-summary',
        'Done when: the checks pass'
      ]
    });
  }
  assert.deepEqual(calls, ['/api/protocol/create', '/api/protocol/prompt']);
  assert.deepEqual(
    stdout.map(line => JSON.parse(line)),
    [created, prompted]
  );
  assert.ok(stderr.includes('SESSION_KEY=test-key\n'));
});

test('top-level create and prompt forward instructions and objective settings through protocol', async t => {
  const calls: string[] = [];
  const objectivesJson = JSON.stringify([
    { instructions: 'First objective', reasoningEffort: 'high', agent: 'codex' },
    { instructions: 'Second objective', title: 'Follow-up' }
  ]);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    calls.push(route);
    const { flags, positional } = JSON.parse(String(init.body));
    assert.equal(init.method, 'POST');
    assert.deepEqual(positional, []);
    if (route === '/api/protocol/create') {
      assert.deepEqual(flags, {
        '--project-id': 'project-1',
        '--objectives-json': objectivesJson,
        '--no-auto-advance': true
      });
      return Response.json(created);
    }
    assert.equal(route, '/api/protocol/prompt');
    assert.deepEqual(flags, {
      '--project-id': 'project-1',
      '--objective-instructions': 'Work now',
      '--objective-summary': 'Done when: the checks pass',
      '--agent': 'codex',
      '--objective-agent': 'codex',
      '--objective-model': 'model',
      '--objective-reasoning-effort': 'high'
    });
    return Response.json(prompted);
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  t.mock.method(process.stdout, 'write', (line: string) => {
    stdout.push(line);
    return true;
  });
  t.mock.method(process.stderr, 'write', (line: string) => {
    stderr.push(line);
    return true;
  });
  await runCli({
    primaryCommand: 'ovld',
    argv: [
      'create',
      '--project-id',
      'project-1',
      '--objectives-json',
      objectivesJson,
      '--no-auto-advance'
    ]
  });
  await runCli({
    primaryCommand: 'ovld',
    argv: [
      'prompt',
      '--project-id=project-1',
      '--objective-summary',
      'Done when: the checks pass',
      '--agent',
      'codex',
      '--objective-agent',
      'codex',
      '--objective-model',
      'model',
      '--objective-reasoning-effort',
      'high',
      '--json',
      '--',
      'Work',
      'now'
    ]
  });
  assert.deepEqual(calls, ['/api/protocol/create', '/api/protocol/prompt']);
  assert.deepEqual(
    stdout.map(line => JSON.parse(line)),
    [created, prompted]
  );
  assert.equal(stderr.filter(line => line.includes(warning.message)).length, 2);
  assert.ok(stderr.includes('SESSION_KEY=test-key\n'));
  await assert.rejects(
    runCli({ primaryCommand: 'ovld', argv: ['prompt', '--prompt', 'Work'] }),
    /Unknown flag/
  );
});
