import {
  CLOUD_WAIT_MAX_SECONDS,
  HEADLESS_DEFAULT_LIMIT_SECONDS
} from '@overlord/core/service/inbox-wait-guidance';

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

/** Which host runs this wait, as far as its environment says (see inbox-wait-guidance). */
export type WaitHost = 'claude-cloud' | 'claude-headless' | 'claude-interactive' | 'other';

export function detectWaitHost(env: NodeJS.ProcessEnv): WaitHost {
  if (env.CLAUDECODE !== '1') return 'other';
  if (env.CLAUDE_CODE_REMOTE === 'true') return 'claude-cloud';
  // `claude -p` and the Agent SDK report an sdk-* entrypoint (sdk-cli verified on 2.1.353).
  if (env.CLAUDE_CODE_ENTRYPOINT?.startsWith('sdk-') === true) return 'claude-headless';
  return 'claude-interactive';
}

/**
 * One stderr line when the host is likely to stop this wait before it can exit 0 or 2, so the
 * agent reads a stopped wait as host termination and not as "no reply". Interactive, Latch-hosted
 * and plain terminal waits get none: they have no host limit.
 */
export function waitHostAdvice(seconds: number, env: NodeJS.ProcessEnv): string | undefined {
  const host = detectWaitHost(env);
  if (host === 'claude-cloud' && seconds > CLOUD_WAIT_MAX_SECONDS) {
    return `Note: Claude cloud stops background commands after ${CLOUD_WAIT_MAX_SECONDS} seconds by default. Use --wait-for ${CLOUD_WAIT_MAX_SECONDS} or less, or a Bash timeout of at least ${(seconds + 60) * 1000} ms. If this wait is stopped, it acknowledged nothing: run inbox once without a wait.`;
  }
  if (host === 'claude-headless' && seconds > HEADLESS_DEFAULT_LIMIT_SECONDS) {
    return `Note: claude -p stops a command after ${HEADLESS_DEFAULT_LIMIT_SECONDS} seconds unless the Bash call passes a timeout of at least ${(seconds + 60) * 1000} ms, and stops background work when nothing reads its output. If this wait is stopped, it acknowledged nothing: run inbox once without a wait.`;
  }
  return undefined;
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
