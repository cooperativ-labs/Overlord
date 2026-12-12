import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { overlordMcpToolDefinitions } from '../../packages/contract/src/mcp-tools.ts';
import { renderConnectorMcpShim } from '../src/connector-core-render.ts';

function runShim(
  adapterKey: string,
  requests: Array<{ method: string; params?: unknown }>,
  hooks = false
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'ovld-local-mcp-'));
  const shim = path.join(directory, 'shim.mjs');
  const ovld = path.join(directory, 'ovld');
  try {
    writeFileSync(shim, renderConnectorMcpShim({ adapterKey }));
    writeFileSync(
      ovld,
      `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv[0] === 'status-line') {
  console.log(JSON.stringify({ type: 'text', children: [argv.at(-1)] }));
} else if (argv[1] === 'hook-event') {
  const payload = process.getBuiltinModule('node:fs').readFileSync(0, 'utf8');
  console.log(JSON.stringify({ hookOutput: { decision: 'block', reason: JSON.parse(payload).hook_event_name } }));
} else {
  console.log(JSON.stringify(argv));
}
`,
      { mode: 0o700 }
    );
    const run = spawnSync(process.execPath, [shim, ...(hooks ? ['--hooks'] : [])], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        OVLD_HOME: directory,
        OVLD_BIN: ovld,
        OVERLORD_MISSION_ID: 'coo:1'
      },
      input: requests
        .map((request, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...request }) + '\n')
        .join(''),
      encoding: 'utf8',
      timeout: 10_000
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    const replies = new Map(
      run.stdout
        .trim()
        .split('\n')
        .map(line => {
          const { id, result } = JSON.parse(line);
          return [id, result];
        })
    );
    assert.equal(replies.size, requests.length);
    return requests.map((_, i) => replies.get(i + 1));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function localCatalog(defaultAgent: string) {
  return overlordMcpToolDefinitions({ defaultAgent }).map(
    ({ outputSchema: _outputSchema, ...tool }) => tool
  );
}

function call(name: string, args: Record<string, unknown>) {
  return { method: 'tools/call', params: { name, arguments: args } };
}

test('installed local MCP preserves its complete ordered catalog and representative CLI mappings', () => {
  const [catalog, attach, projectMissions] = runShim('cursor', [
    { method: 'tools/list' },
    call('overlord_attach_session', { objectiveId: 'coo:1.abcd' }),
    call('overlord_render_project_missions', { projectId: 'project', offset: 2 })
  ]);
  // The rendered shim lists the shared catalog verbatim and in order, without `outputSchema`.
  assert.equal(JSON.stringify(catalog.tools), JSON.stringify(localCatalog('cursor')));
  for (const [result, argv] of [
    [
      attach,
      [
        'protocol',
        'attach',
        '--connection-method',
        'mcp',
        '--mission-id',
        'coo:1',
        '--objective-id',
        'coo:1.abcd',
        '--agent',
        'cursor'
      ]
    ],
    [projectMissions, ['protocol', 'project-missions', '--project-id', 'project', '--offset', '2']]
  ]) {
    assert.deepEqual(result, {
      content: [{ type: 'text', text: JSON.stringify(argv, null, 2) }],
      structuredContent: argv
    });
  }
});

test('installed Claude hook mode keeps tools hidden and returns exact hook answers', () => {
  const replies = runShim(
    'claude',
    [
      { method: 'tools/list' },
      call('overlord_hook_stop', { hook_event_name: 'Stop', stop_hook_active: 'false' }),
      call('overlord_hook_stop', { hook_event_name: 'UserPromptSubmit' })
    ],
    true
  );
  assert.deepEqual(replies, [
    { tools: [] },
    { content: [{ type: 'text', text: '{"decision":"block","reason":"Stop"}' }] },
    { content: [{ type: 'text', text: '{}' }] }
  ]);
});

test('only the installed Codex tool server lists the status line provider', () => {
  const [initialize, { tools }] = runShim('codex', [
    { method: 'initialize' },
    { method: 'tools/list' }
  ]);
  assert.equal(initialize.serverInfo.name, 'overlord-codex');
  assert.deepEqual(initialize.capabilities, {
    tools: { listChanged: false },
    resources: { listChanged: false }
  });
  assert.equal(tools.length, localCatalog('codex').length + 1);
  assert.equal(tools.at(-1).name, 'overlord_status_line');

  const [cursor] = runShim('cursor', [{ method: 'initialize' }]);
  assert.equal(cursor.serverInfo.name, 'overlord-cursor');
  assert.deepEqual(cursor.capabilities, { tools: { listChanged: false } });
});

test('installed Codex status line keeps the built-in items and the CLI segment', () => {
  const uri = 'ui://overlord/status-line';
  const [result] = runShim('codex', [
    {
      method: 'resources/read',
      params: {
        uri,
        _meta: {
          'com.openai/codex-statusline-state': {
            thread: { id: 'test-thread', model: { display_name: 'Model', reasoning_level: 'high' } }
          }
        }
      }
    }
  ]);
  assert.deepEqual(result, {
    contents: [
      {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({
          type: 'row',
          props: { gap: 1, wrap: 'nowrap' },
          children: [
            { type: 'text', props: { color: 'status-model' }, children: ['Model high'] },
            { type: 'text', props: { color: 'status-metadata' }, children: ['·'] },
            { type: 'text', children: ['test-thread'] }
          ]
        })
      }
    ]
  });
});
