import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * MCP Apps foundations (coo:1469.0yh9): the server reads the client's
 * `capabilities.extensions["io.modelcontextprotocol/ui"]` at `initialize`, remembers it under
 * the `Mcp-Session-Id` it issues, and a client without the extension gets tools and results
 * with no UI metadata (text and structured content only). Widget HTML comes from the
 * `@overlord/mcp-ui` build, with the inline page as fallback.
 */
const tempDir = mkdtempSync(path.join(tmpdir(), 'overlord-mcp-ui-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
await bootstrapIntegrationTestDb({ sqlitePath: path.join(tempDir, 'webapp.sqlite') });

const { dispatchMcpRequest, handleMcpPost, mcpRequestContext, withoutUiMeta } =
  await import('../mcp/server.ts');
const { McpClientSessionStore, MCP_UI_EXTENSION_ID, uiSupportFromCapabilities } =
  await import('../mcp/client-sessions.ts');
const { hostedMcpToolDefinitions } = await import('../mcp/tool-catalog.ts');
const { hostedMcpWidgetResources, MCP_APP_MIME_TYPE, readHostedMcpWidget } =
  await import('../mcp/widgets.ts');

after(() => rmSync(tempDir, { recursive: true, force: true }));

const UI_CAPABILITIES = {
  extensions: { [MCP_UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } }
};

type Rpc = Record<string, any>;
let nextId = 1;

function initializeParams(capabilities: unknown) {
  return {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'test-client', version: '1.0.0' },
    capabilities
  };
}

/** Posts through the HTTP handler so the session header round-trips. */
async function post(body: unknown, sessionId?: string) {
  const headers: Record<string, string> = {};
  let json: unknown;
  const req = {
    body,
    get: (name: string) => (name.toLowerCase() === 'mcp-session-id' ? sessionId : undefined)
  };
  const res = {
    setHeader: (name: string, value: string) => {
      headers[name.toLowerCase()] = value;
    },
    json: (value: unknown) => {
      json = value;
    }
  };
  let failure: unknown;
  await handleMcpPost(req as never, res as never, (error?: unknown) => {
    failure = error;
  });
  assert.equal(failure, undefined);
  return { headers, json: json as Rpc };
}

function uiToolNames(tools: Array<Record<string, any>>): string[] {
  return tools
    .filter(tool => tool._meta?.ui?.resourceUri)
    .map(tool => tool.name)
    .sort();
}

const expectedUiTools = hostedMcpToolDefinitions
  .filter(tool => (tool._meta as Record<string, any> | undefined)?.ui?.resourceUri)
  .map(tool => tool.name)
  .sort();

test('the UI extension is read from initialize capabilities', () => {
  assert.equal(uiSupportFromCapabilities(UI_CAPABILITIES), 'supported');
  assert.equal(
    uiSupportFromCapabilities({ extensions: { [MCP_UI_EXTENSION_ID]: {} } }),
    'supported',
    'an extension entry without mimeTypes is taken as the standard profile'
  );
  assert.equal(
    uiSupportFromCapabilities({
      extensions: { [MCP_UI_EXTENSION_ID]: { mimeTypes: ['text/html'] } }
    }),
    'unsupported',
    'a client that renders a different profile does not get our widgets'
  );
  assert.equal(uiSupportFromCapabilities({ tools: {} }), 'unsupported');
  assert.equal(uiSupportFromCapabilities(undefined), 'unsupported');
});

test('initialize issues an Mcp-Session-Id and a UI client keeps the widget metadata', async () => {
  const init = await post({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: initializeParams(UI_CAPABILITIES)
  });
  const sessionId = init.headers['mcp-session-id'];
  assert.match(sessionId ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(mcpRequestContext(sessionId).ui, 'supported');

  const list = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' }, sessionId);
  assert.ok(expectedUiTools.length > 0, 'the catalog links at least one tool to a widget');
  assert.deepEqual(uiToolNames(list.json.result.tools), expectedUiTools);
  const resources = await post(
    { jsonrpc: '2.0', id: nextId++, method: 'resources/list' },
    sessionId
  );
  assert.equal(resources.json.result.resources.length, hostedMcpWidgetResources.length);
  assert.equal(list.headers['mcp-session-id'], undefined, 'only initialize issues a session');
});

test('a client without the UI extension gets no UI metadata or widget resources', async () => {
  const init = await post({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: initializeParams({ tools: {} })
  });
  const sessionId = init.headers['mcp-session-id'];
  assert.equal(mcpRequestContext(sessionId).ui, 'unsupported');

  const list = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' }, sessionId);
  for (const tool of list.json.result.tools as Array<Record<string, any>>) {
    assert.equal(tool._meta?.ui, undefined, `${tool.name} has no _meta.ui`);
    assert.equal(tool._meta?.['openai/outputTemplate'], undefined, `${tool.name} has no template`);
    assert.equal(
      typeof tool.outputSchema,
      'object',
      `${tool.name} still describes its structured content`
    );
  }
  // Task support is not UI metadata and survives.
  const deliver = (list.json.result.tools as Array<Record<string, any>>).find(
    tool => tool.name === 'overlord_deliver_session'
  );
  assert.deepEqual(deliver?.execution, { taskSupport: 'optional' });
  const resources = await post(
    { jsonrpc: '2.0', id: nextId++, method: 'resources/list' },
    sessionId
  );
  assert.deepEqual(resources.json.result.resources, []);
});

test('a batch that initializes applies the capability to the rest of the batch', async () => {
  const batch = await post([
    { jsonrpc: '2.0', id: nextId++, method: 'initialize', params: initializeParams({}) },
    { jsonrpc: '2.0', id: nextId++, method: 'tools/list' }
  ]);
  assert.ok(batch.headers['mcp-session-id']);
  const [, list] = batch.json as unknown as Rpc[];
  assert.deepEqual(uiToolNames(list!.result.tools), []);
});

test('an unknown or missing session keeps the UI metadata as before detection', async () => {
  for (const sessionId of [undefined, 'not-a-session', '00000000-0000-4000-8000-000000000000']) {
    assert.equal(mcpRequestContext(sessionId).ui, 'unknown');
    const list = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' }, sessionId);
    assert.deepEqual(uiToolNames(list.json.result.tools), expectedUiTools);
  }
  const direct = (await dispatchMcpRequest({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'tools/list'
  })) as Rpc;
  assert.deepEqual(uiToolNames(direct.result.tools), expectedUiTools);
});

test('withoutUiMeta drops only the widget keys', () => {
  const tool = {
    ...hostedMcpToolDefinitions[0]!,
    _meta: { ui: { resourceUri: 'ui://x' }, 'openai/outputTemplate': 'ui://x', other: 1 }
  };
  assert.deepEqual(withoutUiMeta(tool)._meta, { other: 1 });
  const bare = withoutUiMeta({ ...tool, _meta: { ui: { resourceUri: 'ui://x' } } });
  assert.equal('_meta' in bare, false);
});

test('client sessions are bound to their owner, expire when idle and are capped', () => {
  let now = 1_000;
  const store = new McpClientSessionStore({ maxSessions: 2, idleTtlMs: 100, now: () => now });
  const a = store.create('owner-a', initializeParams(UI_CAPABILITIES));
  assert.equal(a.clientName, 'test-client');
  assert.equal(store.get(a.id, 'owner-b'), null, 'another owner cannot read it');
  assert.equal(store.get(a.id, 'owner-a')?.ui, 'supported');
  now += 101;
  assert.equal(store.get(a.id, 'owner-a'), null, 'idle past the ttl');
  const b = store.create('owner-a', {});
  const c = store.create('owner-a', {});
  const d = store.create('owner-a', {});
  assert.equal(store.size, 2);
  assert.equal(store.get(b.id, 'owner-a'), null, 'the oldest is dropped past the cap');
  assert.ok(store.get(c.id, 'owner-a'));
  assert.ok(store.get(d.id, 'owner-a'));
  assert.equal(store.get('bad id with spaces', 'owner-a'), null);
});

test('widgets are served from the @overlord/mcp-ui build when present', () => {
  const dist = mkdtempSync(path.join(tempDir, 'dist-'));
  const built =
    '<!doctype html><html><body><div id="root"></div><script type="module">/*built*/</script></body></html>';
  // Each widget has its own built file (ADR 0130: mission cards and project missions;
  // ADR 0131: action items; ADR 0132: objective queue).
  for (const file of [
    'structured-result.html',
    'mission-cards.html',
    'project-missions.html',
    'action-items.html',
    'objective-queue.html'
  ]) {
    writeFileSync(path.join(dist, file), built);
  }
  for (const resource of hostedMcpWidgetResources) {
    const loaded = readHostedMcpWidget(resource.uri, {
      distDirs: [path.join(tempDir, 'missing'), dist]
    });
    assert.ok(loaded, resource.uri);
    assert.equal(loaded.source, 'built');
    assert.equal(loaded.text, built);
    assert.equal(loaded.mimeType, MCP_APP_MIME_TYPE);
    assert.deepEqual(loaded._meta, {
      ui: {
        csp: { connectDomains: [], resourceDomains: [], frameDomains: [] },
        prefersBorder: true
      }
    });
  }
  const fallback = readHostedMcpWidget(hostedMcpWidgetResources[0]!.uri, { distDirs: [] });
  assert.equal(fallback?.source, 'fallback');
  assert.match(fallback?.text ?? '', /ui\/initialize/);
  assert.equal(readHostedMcpWidget('ui://overlord/unknown.html', { distDirs: [dist] }), null);
});
