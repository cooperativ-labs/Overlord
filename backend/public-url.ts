import type { Request } from 'express';

/**
 * Public-origin helpers with no runtime imports, so the MCP server can build
 * `Open in Overlord` links (ADR 0130) without loading the auth stack.
 */

/** Whether a `Host` header names this machine rather than a public origin. */
export function isLocalHostHeader(host: string): boolean {
  const hostname = host.replace(/:\d+$/, '').toLowerCase();
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

/**
 * The web app origin used for browser links, OAuth consent, and the legacy
 * MCP resource.
 *
 * `OVERLORD_WEBAPP_PUBLIC_URL` / `OVERLORD_PUBLIC_URL` is authoritative, and is
 * required whenever clients arrive through a different origin: the hosted web
 * app proxies `/mcp` and the OAuth endpoints to this backend, so a client that
 * connected to the web app sends that origin as its `resource` while this
 * server, left to itself, can only describe its own hostname.
 *
 * The fallback derives the origin from the request's own `Host`, deliberately
 * never from `X-Forwarded-Host`: that header is attacker-controlled on a
 * directly reachable backend, and it feeds both the resource binding and the
 * `/oauth/authorize` redirect. The scheme is assumed `https` for any non-local
 * host, because a TLS-terminating proxy speaks plain HTTP to the app —
 * `req.protocol` would otherwise publish `http://` URLs that no MCP client can
 * use, and that no client's `resource` will ever match.
 */
export function webPublicBaseUrl(req: Request): string {
  const configured = configuredWebPublicUrl();
  if (configured) return configured.replace(/\/+$/, '');
  const host = req.get('host') ?? 'localhost';
  const protocol = isLocalHostHeader(host) ? req.protocol : 'https';
  return `${protocol}://${host}`;
}

export function configuredWebPublicUrl(): string | undefined {
  return process.env.OVERLORD_WEBAPP_PUBLIC_URL?.trim() || process.env.OVERLORD_PUBLIC_URL?.trim();
}
