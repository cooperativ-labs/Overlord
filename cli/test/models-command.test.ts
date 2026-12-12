import assert from 'node:assert/strict';
import test from 'node:test';

import { runCli } from '../src/index.ts';

test('models catalog forwards project and workspace scope and prints the protocol result', async t => {
  const catalog = {
    agents: [{ key: 'codex', models: [{ id: 'example', reasoningOptions: ['high'] }] }]
  };
  const selection = { status: 'workspace_selection_required', workspaces: [{ id: 'workspace' }] };
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, '/api/protocol/agent-catalog');
    assert.equal(init.method, 'POST');
    const { flags } = JSON.parse(String(init.body));
    if (Object.keys(flags).length === 0) return Response.json(selection);
    assert.deepEqual(flags, { '--project-id': 'project', '--workspace-id': 'workspace' });
    return Response.json(catalog);
  });
  const lines: string[] = [];
  t.mock.method(process.stdout, 'write', (line: string) => {
    lines.push(line);
    return true;
  });

  await runCli({
    primaryCommand: 'ovld',
    argv: ['models', 'catalog', '--project-id', 'project', '--workspace-id', 'workspace', '--json']
  });
  await runCli({ primaryCommand: 'ovld', argv: ['models', 'catalog'] });
  await assert.rejects(
    runCli({ primaryCommand: 'ovld', argv: ['models', 'catalog', '--project-id'] }),
    /Missing value for --project-id/
  );
  await assert.rejects(
    runCli({ primaryCommand: 'ovld', argv: ['models', 'catalog', '--sync'] }),
    /Usage: ovld models catalog/
  );
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(
    lines.map(line => JSON.parse(line)),
    [catalog, selection]
  );
});
