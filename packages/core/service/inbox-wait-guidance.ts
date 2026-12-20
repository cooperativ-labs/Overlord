/**
 * Host-fit guidance for `ovld protocol inbox --wait-for` (ADR 0177).
 *
 * The wait itself is host-neutral, but the host that runs it may stop it first:
 * - `claude -p` (headless) stops a command after 10 minutes unless the Bash tool
 *   call passes a longer `timeout` (up to 2 hours), and stops background work
 *   when nothing reads the process's stdout any more;
 * - Claude Code on the web (cloud) stops a background command after 30 minutes
 *   by default (2 hours at most);
 * - an interactive Claude Code session, including one hosted by Latch on a Mac,
 *   and a plain terminal have no such limit.
 *
 * A wait the host stopped is neither mail (exit 0) nor a timeout (exit 2): it
 * acknowledged nothing and proves nothing, so the agent recovers by polling.
 * Fixed text only: message content never enters instructions.
 */

/** The worker wait used by attach guidance and the 15-minute escalation. */
export const WORKER_WAIT_SECONDS = 900;

/** Bash `timeout` (ms) that covers the worker wait with a minute to spare. */
export const WORKER_WAIT_BASH_TIMEOUT_MS = (WORKER_WAIT_SECONDS + 60) * 1000;

/** Default longest wait for a Claude cloud session (its 30-minute background limit). */
export const CLOUD_WAIT_MAX_SECONDS = 1800;

/** Default command limit in `claude -p` when the Bash call passes no `timeout`. */
export const HEADLESS_DEFAULT_LIMIT_SECONDS = 600;

/** How the three outcomes of a wait read, and how to recover from the third. */
export const INBOX_WAIT_OUTCOMES =
  'exit 0 means mail, exit 2 means no reply yet; any other end (a signal, a "stopped" or "timed out" notice from your host, or no exit code) means your host stopped the wait: nothing was acknowledged, so run `ovld protocol inbox` once without a wait to check, then wait again';

/** Host limits a CLI wait must fit, in the order an agent should check them. */
export const INBOX_WAIT_HOST_FIT = `In Claude Code, run it as a background Bash command with \`timeout\` ${WORKER_WAIT_BASH_TIMEOUT_MS} (a \`claude -p\` run otherwise stops it after 10 minutes), and keep each wait within ${CLOUD_WAIT_MAX_SECONDS} seconds in a Claude cloud session; an interactive or Latch-hosted session has no limit`;
