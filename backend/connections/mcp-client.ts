import { egressFetch, type FetchLike } from './egress.ts';
// Only used at sign-in to record workspaces visible to the granted account.
const CALL_TIMEOUT_MS = 15_000;
const RESPONSE_BYTES = 1024 * 1024;
const PROTOCOL_VERSION = '2025-06-18';

export class KnowledgebaseMcp {
  private rpcId = 0;
  constructor(
    private readonly options: {
      mcpUrl: string;
      egressOrigins: readonly string[];
      fetch: FetchLike;
    }
  ) {}

  private async post(token: string, session: string | null, body: unknown) {
    const response = await egressFetch(
      this.options.fetch,
      this.options.egressOrigins,
      this.options.mcpUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          'mcp-protocol-version': PROTOCOL_VERSION,
          ...(session ? { 'mcp-session-id': session } : {})
        },
        body: JSON.stringify(body)
      },
      { timeoutMs: CALL_TIMEOUT_MS, maxBytes: RESPONSE_BYTES }
    );
    return {
      status: response.status,
      text: response.truncated ? '' : response.text,
      session: response.headers.get('mcp-session-id')
    };
  }

  private async initializeSession(token: string) {
    const id = ++this.rpcId;
    const init = await this.post(token, null, {
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'overlord', version: '1' }
      }
    });
    if (init.status !== 200 || !parseRpcMessage(init.text, id)?.result)
      throw new Error('Knowledgebase MCP initialization failed');
    await this.post(token, init.session, { jsonrpc: '2.0', method: 'notifications/initialized' });
    return init.session;
  }

  /** Workspaces visible to a token; used by the connections module right after sign-in. */
  async listWorkspacesWithToken(accessToken: string): Promise<string[] | null> {
    try {
      let session = await this.initializeSession(accessToken);
      const id = ++this.rpcId;
      const body = {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'list_workspaces', arguments: {} }
      };
      let response = await this.post(accessToken, session, body);
      if (response.status === 404 && session) {
        session = await this.initializeSession(accessToken);
        response = await this.post(accessToken, session, body);
      }
      if (response.status !== 200) return null;
      const result = parseRpcMessage(response.text, id)?.result;
      return result && typeof result === 'object'
        ? workspacesFrom(toolText(result as Record<string, unknown>))
        : null;
    } catch {
      return null;
    }
  }
}

function parseRpcMessage(text: string, id: number): Record<string, unknown> | null {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) candidates.push(trimmed);
  else
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (data) candidates.push(data);
    }
  for (const candidate of candidates) {
    try {
      const message = JSON.parse(candidate) as Record<string, unknown>;
      if (message && message.id === id) return message;
    } catch {
      /* skip non-JSON frames */
    }
  }
  return null;
}

function toolText(result: Record<string, unknown> | null): string {
  const content = result?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map(item =>
      item && typeof item === 'object' && (item as { type?: unknown }).type === 'text'
        ? String((item as { text?: unknown }).text ?? '')
        : ''
    )
    .join('');
}

function workspacesFrom(text: string): string[] | null {
  try {
    const parsed = JSON.parse(text) as { workspaces?: unknown };
    if (!Array.isArray(parsed.workspaces)) return null;
    return parsed.workspaces
      .map(w => (w && typeof w === 'object' ? (w as { slug?: unknown }).slug : w))
      .filter(
        (slug): slug is string => typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)
      );
  } catch {
    return null;
  }
}
