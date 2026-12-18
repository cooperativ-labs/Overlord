import { CliError } from '../errors.js';

/** Largest server wait per poll (Protocol inbox `--wait-ms`). */
export const INBOX_POLL_MS = 5000;
/** Exit code when the deadline passes with no message (ADR 0177). */
export const INBOX_TIMEOUT_EXIT_CODE = 2;

/** `--wait-for` takes integer seconds 1..86400, optionally suffixed with `s`. */
export function parseWaitFor(value: unknown): number {
  const match = typeof value === 'string' ? /^([1-9]\d{0,4})s?$/.exec(value) : null;
  const seconds = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86_400) {
    throw new CliError({ message: '--wait-for takes whole seconds from 1 to 86400, such as 900.' });
  }
  return seconds;
}

type InboxPage = { messages?: unknown[]; nextCursor?: unknown };

/**
 * Loops the bounded server inbox wait until a message arrives or the deadline
 * passes. It only polls Overlord: no model call, no acknowledgement. Each
 * request rechecks authority on the server, so revocation ends the wait with
 * an error.
 */
export async function waitForInbox({
  seconds,
  flags,
  post,
  now = () => Date.now()
}: {
  seconds: number;
  flags: Record<string, string | true>;
  post: (flags: Record<string, string | true>) => Promise<unknown>;
  now?: () => number;
}): Promise<{ result: unknown; received: boolean }> {
  const deadline = now() + seconds * 1000;
  let cursor = typeof flags['--cursor'] === 'string' ? flags['--cursor'] : undefined;
  for (;;) {
    const waitMs = Math.max(0, Math.min(INBOX_POLL_MS, deadline - now()));
    const request: Record<string, string | true> = { ...flags, '--wait-ms': String(waitMs) };
    if (cursor === undefined) delete request['--cursor'];
    else request['--cursor'] = cursor;
    const result = await post(request);
    const page = (result ?? {}) as InboxPage;
    if (Array.isArray(page.messages) && page.messages.length > 0) return { result, received: true };
    if (typeof page.nextCursor === 'string') cursor = page.nextCursor;
    if (now() >= deadline) return { result, received: false };
  }
}
