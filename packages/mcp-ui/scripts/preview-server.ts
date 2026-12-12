/**
 * Preview MCP server for checking built widgets in an MCP Apps test host such as the
 * ext-apps basic-host (github.com/modelcontextprotocol/ext-apps, examples/basic-host).
 *
 * Development only: it listens on 127.0.0.1, has no authentication and serves fixture
 * data, never Overlord data. The hosted server (mcp/server.ts) serves the production
 * widgets. The script first builds every widget, including the dev-only placeholder:
 *
 *   yarn workspace @overlord/mcp-ui preview:server          # http://127.0.0.1:3901/mcp
 *   PREVIEW_PORT=4000 yarn workspace @overlord/mcp-ui preview:server
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const distRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const port = Number(process.env.PREVIEW_PORT ?? '3901');
const MIME = 'text/html;profile=mcp-app';
const CSP = { connectDomains: [], resourceDomains: [], frameDomains: [] };

const RESOURCES = [
  {
    uri: 'ui://overlord-preview/placeholder.html',
    name: 'Overlord widget foundations placeholder',
    file: 'placeholder.html'
  },
  {
    uri: 'ui://overlord-preview/structured-result.html',
    name: 'Overlord structured result',
    file: 'structured-result.html'
  }
] as const;

const TOOLS = [
  {
    name: 'overlord_preview_widget',
    title: 'Overlord widget foundations',
    description:
      'Shows the Overlord widget foundations placeholder: host context, bridge features and the shared states.',
    inputSchema: {
      type: 'object',
      properties: { scenario: { type: 'string', enum: ['ready', 'empty', 'error', 'expired'] } },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true
    },
    _meta: { ui: { resourceUri: RESOURCES[0].uri } }
  },
  {
    name: 'overlord_preview_structured_result',
    title: 'Sample missions',
    description: 'Shows fixture missions in the generic structured-result widget.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true
    },
    _meta: { ui: { resourceUri: RESOURCES[1].uri } }
  }
];

function previewResult(name: string, args: Record<string, unknown>) {
  if (name === 'overlord_preview_structured_result') {
    const structured = {
      project: 'Sample project',
      total: 3,
      generatedAt: new Date().toISOString(),
      missions: [
        { title: 'Wage finding exports', displayId: 'ovl:412', state: 'review' },
        { title: 'Webhook route schemas', displayId: 'ovl:418', state: 'execute' },
        { title: 'Rotate signing keys', displayId: 'ovl:421', state: 'next' }
      ]
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
      structuredContent: structured
    };
  }
  const scenario = typeof args.scenario === 'string' ? args.scenario : 'ready';
  if (scenario === 'error') {
    return {
      content: [{ type: 'text', text: 'Overlord did not answer in time (preview).' }],
      isError: true
    };
  }
  if (scenario === 'expired') {
    return {
      content: [{ type: 'text', text: 'Unauthorized: token expired (preview).' }],
      isError: true
    };
  }
  const structured =
    scenario === 'empty'
      ? { scenario }
      : {
          scenario,
          generatedAt: new Date().toISOString(),
          sample: {
            title: 'Interactive Overlord MCP Apps',
            displayId: 'ovl:1469',
            agent: 'claude',
            statusType: 'review'
          }
        };
  return {
    content: [{ type: 'text', text: `Overlord preview (${scenario}).` }],
    structuredContent: structured
  };
}

function rpc(message: Record<string, unknown>): Record<string, unknown> | null {
  const id = message.id ?? null;
  const params = (message.params ?? {}) as Record<string, unknown>;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  switch (message.method) {
    case 'initialize':
      return ok({
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-11-25',
        serverInfo: { name: 'overlord-widget-preview', version: '0.1.0' },
        capabilities: { tools: {}, resources: {} }
      });
    case 'notifications/initialized':
      return null;
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call':
      return ok(
        previewResult(
          String(params.name ?? ''),
          (params.arguments ?? {}) as Record<string, unknown>
        )
      );
    case 'resources/list':
      return ok({
        resources: RESOURCES.map(({ uri, name }) => ({
          uri,
          name,
          mimeType: MIME,
          _meta: { ui: { csp: CSP, prefersBorder: true } }
        }))
      });
    case 'resources/read': {
      const resource = RESOURCES.find(candidate => candidate.uri === params.uri);
      if (!resource)
        return { jsonrpc: '2.0', id, error: { code: -32002, message: 'Unknown resource' } };
      return ok({
        contents: [
          {
            uri: resource.uri,
            mimeType: MIME,
            text: readFileSync(path.join(distRoot, resource.file), 'utf8'),
            _meta: { ui: { csp: CSP, prefersBorder: true } }
          }
        ]
      });
    }
    default:
      return id === null
        ? null
        : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  }
}

function cors(res: ServerResponse) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('access-control-allow-headers', '*');
  res.setHeader('access-control-expose-headers', 'mcp-session-id');
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
}

createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') return void res.writeHead(204).end();
  if (!req.url?.startsWith('/mcp')) return void res.writeHead(404).end();
  if (req.method !== 'POST') return void res.writeHead(405).end();
  const payload = await body(req).catch(() => null);
  const messages = Array.isArray(payload) ? payload : [payload];
  const replies = messages
    .map(message =>
      message && typeof message === 'object' ? rpc(message as Record<string, unknown>) : null
    )
    .filter(reply => reply !== null);
  if (replies.length === 0) return void res.writeHead(202).end();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(Array.isArray(payload) ? replies : replies[0]));
}).listen(port, '127.0.0.1', () => {
  console.log(`Overlord widget preview MCP server on http://127.0.0.1:${port}/mcp`);
});
