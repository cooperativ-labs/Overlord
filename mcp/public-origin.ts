/** Parse a configured origin without accepting URL parser path normalization. */
export function parseHttpOrigin(value: string, setting: string, httpsOnly = false): URL {
  const parsed = URL.parse(value);
  if (
    !/^https?:\/\/[^/?#\\\s@]+\/?$/.test(value) ||
    !parsed ||
    (httpsOnly && parsed.protocol !== 'https:')
  ) {
    throw new Error(`${setting} must be an ${httpsOnly ? 'HTTPS' : 'HTTP(S)'} origin`);
  }
  return parsed;
}

export function configuredMcpPublicOrigin(): string | undefined {
  const value = process.env.OVERLORD_MCP_PUBLIC_URL?.trim();
  return value ? parseHttpOrigin(value, 'OVERLORD_MCP_PUBLIC_URL', true).origin : undefined;
}
