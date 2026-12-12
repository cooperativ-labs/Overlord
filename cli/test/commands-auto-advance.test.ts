import assert from 'node:assert/strict';
import test from 'node:test';

import { runCli } from '../src/index.ts';

test('ovld create discovers a project and forwards auto-advance and a stdin batch', async t => {
  const calls: string[] = [];
  const stdin = JSON.stringify([{ instructions: 'First objective' }]);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    calls.push(route);
    if (route === '/api/workspaces') return Response.json([{ id: 'workspace-1' }]);
    if (route === '/api/workspaces/workspace-1/projects') {
      return Response.json([{ id: 'project-1' }, { id: 'project-2' }]);
    }
    assert.equal(route, '/api/protocol/create');
    assert.equal(init.method, 'POST');
    const { flags, fileInputs } = JSON.parse(String(init.body));
    assert.deepEqual(flags, {
      '--project-id': 'project-1',
      '--objectives-file': '-',
      '--auto-advance': true
    });
    assert.deepEqual(fileInputs, { '--objectives-file': stdin });
    return Response.json({
      mission: { displayId: 'local:1' },
      objectives: [{ autoAdvance: true }]
    });
  });
  const stdout: string[] = [];
  t.mock.method(process.stdout, 'write', (line: string) => {
    stdout.push(line);
    return true;
  });
  await runCli({
    primaryCommand: 'ovld',
    argv: ['create', '--objectives-file', '-', '--auto-advance'],
    stdin
  });
  assert.deepEqual(calls, [
    '/api/workspaces',
    '/api/workspaces/workspace-1/projects',
    '/api/protocol/create'
  ]);
  assert.equal(JSON.parse(stdout.join('')).objectives[0].autoAdvance, true);
});
