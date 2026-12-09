import { randomUUID } from 'node:crypto';

import { isRecord } from './records.ts';
import { MCP_APP_MIME_TYPE } from './widgets.ts';

/** MCP Apps extension id a client lists under `capabilities.extensions` (spec 2026-01-26). */
export const MCP_UI_EXTENSION_ID = 'io.modelcontextprotocol/ui';

/**
 * Whether the calling client can mount MCP Apps widgets.
 *
 * - `supported`: its `initialize` declared the UI extension (with our MIME type, or none named).
 * - `unsupported`: its `initialize` was seen and did not declare it.
 * - `unknown`: no session to read it from (a client that sends no `Mcp-Session-Id`, or a
 *   session this process no longer holds, for example after a restart). Unknown keeps the
 *   UI metadata, as before capability detection, so no widget host loses its widgets.
 */
export type McpUiSupport = 'supported' | 'unsupported' | 'unknown';

/** Reads the UI extension from an `initialize` request's `params.capabilities`. */
export function uiSupportFromCapabilities(capabilities: unknown): Exclude<McpUiSupport, 'unknown'> {
  if (!isRecord(capabilities) || !isRecord(capabilities.extensions)) return 'unsupported';
  const ui = capabilities.extensions[MCP_UI_EXTENSION_ID];
  if (!isRecord(ui)) return 'unsupported';
  if (!Array.isArray(ui.mimeTypes)) return 'supported';
  return ui.mimeTypes.includes(MCP_APP_MIME_TYPE) ? 'supported' : 'unsupported';
}

/** What the server remembers about one client between its HTTP requests. */
export type McpClientSession = {
  id: string;
  owner: string;
  ui: Exclude<McpUiSupport, 'unknown'>;
  clientName: string | null;
  lastSeenMs: number;
};

const DEFAULT_MAX_SESSIONS = 10_000;
const DEFAULT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

/**
 * Holds client sessions in memory, keyed by the `Mcp-Session-Id` the server issues on
 * `initialize` (Streamable HTTP). It stores only the client's UI capability and name,
 * never credentials. A session is visible only to the owner that created it, expires
 * after a day idle, and the oldest is dropped past the cap. Losing it is harmless: the
 * client's later requests read as `unknown`.
 */
export class McpClientSessionStore {
  private readonly sessions = new Map<string, McpClientSession>();
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly now: () => number;

  constructor(options: { maxSessions?: number; idleTtlMs?: number; now?: () => number } = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  /** Records an `initialize` and returns the new session id. */
  create(owner: string, initializeParams: unknown): McpClientSession {
    const params = isRecord(initializeParams) ? initializeParams : {};
    const clientInfo = isRecord(params.clientInfo) ? params.clientInfo : {};
    const session: McpClientSession = {
      id: randomUUID(),
      owner,
      ui: uiSupportFromCapabilities(params.capabilities),
      clientName: typeof clientInfo.name === 'string' ? clientInfo.name.slice(0, 200) : null,
      lastSeenMs: this.now()
    };
    this.sessions.set(session.id, session);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return session;
  }

  /** The session for this id and owner, or null when unknown, expired or someone else's. */
  get(sessionId: string | null | undefined, owner: string): McpClientSession | null {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return null;
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const now = this.now();
    if (now - session.lastSeenMs > this.idleTtlMs) {
      this.sessions.delete(sessionId);
      return null;
    }
    if (session.owner !== owner) return null;
    session.lastSeenMs = now;
    // Re-insert so the Map's insertion order stays least-recently-used first.
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, session);
    return session;
  }

  get size(): number {
    return this.sessions.size;
  }
}
