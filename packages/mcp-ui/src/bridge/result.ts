import type { CallToolResult } from '@modelcontextprotocol/client';

/** A tool result reduced to what a widget renders. */
export type ToolOutcome<T = Record<string, unknown>> =
  | { ok: true; structuredContent: T | null; text: string }
  | { ok: false; error: WidgetError };

export type WidgetErrorKind = 'expired_sign_in' | 'forbidden' | 'unavailable' | 'failed';

export type WidgetError = {
  kind: WidgetErrorKind;
  message: string;
  /** The server's error code when the result carried one (for example `invalid_run_queue_order`). */
  code: string | null;
  details: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resultText(result: Pick<CallToolResult, 'content'>): string {
  const parts: string[] = [];
  for (const block of result.content ?? []) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

const EXPIRED_PATTERN =
  /\b(401|unauthori[sz]ed|unauthenticated|invalid[_ ]token|token (has )?expired|sign[ -]?in (again|expired)|reauthori[sz]ation)\b/i;
const FORBIDDEN_PATTERN =
  /\b(403|forbidden|not permitted|permission denied|insufficient (scope|permission)s?|access denied)\b/i;
const UNAVAILABLE_PATTERN = /\b(timed? ?out|timeout|network|unavailable|ECONNRESET|503|502|504)\b/i;

/**
 * Sorts a failure into the cases board 5 draws: an expired sign-in the widget cannot fix
 * itself, a permission gap that degrades controls to read-only, a transient failure that
 * offers a retry, and anything else.
 */
export function classifyWidgetError(
  message: string,
  code: string | null = null,
  details: unknown = null
): WidgetError {
  const probe = `${code ?? ''} ${message}`;
  const kind: WidgetErrorKind = EXPIRED_PATTERN.test(probe)
    ? 'expired_sign_in'
    : FORBIDDEN_PATTERN.test(probe)
      ? 'forbidden'
      : UNAVAILABLE_PATTERN.test(probe)
        ? 'unavailable'
        : 'failed';
  return { kind, message, code, details };
}

/**
 * The server's error text is a message, optionally followed by a JSON block with `code`
 * and `details` (mcp/server.ts `toolErrorText`).
 */
function parseErrorText(text: string): { message: string; code: string | null; details: unknown } {
  const brace = text.indexOf('\n{');
  if (brace >= 0) {
    try {
      const parsed: unknown = JSON.parse(text.slice(brace + 1));
      if (isRecord(parsed) && typeof parsed.code === 'string') {
        return { message: text.slice(0, brace).trim(), code: parsed.code, details: parsed.details };
      }
    } catch {
      // Not the structured tail; keep the whole text as the message.
    }
  }
  return {
    message: text.trim() || 'Overlord could not complete this request.',
    code: null,
    details: null
  };
}

/** Reduces a `tools/call` result (from the host or a notification) to a {@link ToolOutcome}. */
export function toolOutcome<T = Record<string, unknown>>(
  result: Pick<CallToolResult, 'content' | 'structuredContent' | 'isError'>
): ToolOutcome<T> {
  const text = resultText(result);
  if (result.isError === true) {
    const parsed = parseErrorText(text);
    return { ok: false, error: classifyWidgetError(parsed.message, parsed.code, parsed.details) };
  }
  const structured = isRecord(result.structuredContent) ? (result.structuredContent as T) : null;
  return { ok: true, structuredContent: structured, text };
}

/** Wraps a thrown value (host refusal, transport loss, timeout) as a {@link WidgetError}. */
export function errorFromThrown(error: unknown): WidgetError {
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  return classifyWidgetError(message);
}
