import { createServer, type IncomingHttpHeaders, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import { configuredMcpPublicOrigin, parseHttpOrigin } from './public-origin.ts';

const resourceDiscovery = '/.well-known/oauth-protected-resource';
const routes = new Map([
  ['GET /', '/mcp'],
  ['POST /', '/mcp'],
  [`GET ${resourceDiscovery}`, resourceDiscovery],
  ['GET /.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server'],
  ['GET /oauth/authorize', '/oauth/authorize'],
  ['POST /oauth/register', '/oauth/register'],
  ['POST /oauth/token', '/oauth/token'],
  ['POST /oauth/revoke', '/oauth/revoke']
]);

const requestHeaders = [
  'accept',
  'authorization',
  'content-encoding',
  'content-length',
  'content-type',
  'last-event-id',
  'mcp-protocol-version',
  'mcp-session-id',
  'origin',
  'user-agent'
];
const responseHeaders = [
  'access-control-allow-credentials',
  'access-control-allow-origin',
  'access-control-expose-headers',
  'allow',
  'content-encoding',
  'content-language',
  'content-length',
  'content-type',
  'location',
  'mcp-protocol-version',
  'mcp-session-id',
  'retry-after',
  'vary',
  'www-authenticate'
];

function selectHeaders(headers: IncomingHttpHeaders, names: string[]): IncomingHttpHeaders {
  const selected: IncomingHttpHeaders = {};
  for (const name of names) {
    if (headers[name] !== undefined) selected[name] = headers[name];
  }
  return selected;
}

export function createMcpGateway(upstreamUrl: string, publicUrl: string) {
  const upstream = parseHttpOrigin(upstreamUrl, 'OVERLORD_MCP_UPSTREAM_URL');
  const publicOrigin = parseHttpOrigin(publicUrl, 'OVERLORD_MCP_PUBLIC_URL', true).origin;
  const request = upstream.protocol === 'https:' ? httpsRequest : httpRequest;

  return createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const url = req.url ?? '';
    const queryStart = url.indexOf('?');
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    const route = `${req.method} ${path}`;
    if (route === 'GET /health') {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
      return;
    }

    const target = routes.get(route);
    if (!target) {
      res.writeHead(404).end();
      return;
    }

    const proxy = request(
      upstream,
      {
        method: req.method,
        path: queryStart === -1 ? target : target + url.slice(queryStart),
        headers: selectHeaders(req.headers, requestHeaders)
      },
      upstreamResponse => {
        const status = upstreamResponse.statusCode ?? 502;
        const headers = selectHeaders(upstreamResponse.headers, responseHeaders);
        if (target === '/mcp' && status === 401) {
          headers['www-authenticate'] =
            `Bearer resource_metadata="${publicOrigin}${resourceDiscovery}"`;
        }
        res.writeHead(status, headers);
        upstreamResponse.on('error', () => res.destroy());
        upstreamResponse.pipe(res);
      }
    );
    proxy.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    req.on('error', () => proxy.destroy());
    res.on('close', () => {
      if (!res.writableFinished) proxy.destroy();
    });
    req.pipe(proxy);
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer from 1 to 65535');
  }
  const gateway = createMcpGateway(
    process.env.OVERLORD_MCP_UPSTREAM_URL?.trim() ?? '',
    configuredMcpPublicOrigin() ?? ''
  );
  gateway.listen(port, '::', () => process.stdout.write(`MCP gateway listening on port ${port}\n`));
}
