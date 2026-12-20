# ADR 0190: Fit inbox waits to the host that runs them

- Date: 2026-12-20
- Status: accepted
- Amends: 0177
- Related: 0180, 0187
- Contract impact: patch

## Context

ADR 0177 gave workers and coordinators `ovld protocol inbox --wait-for`, a CLI
loop over the bounded Protocol wait that exits 0 on mail, 2 on timeout and 1
on error. Workers are told to wait 900 seconds on a blocking question before
escalating.

Claude Code limits long commands in some hosts (coo:1568, research
`planning/research/claude-code-2.1.353-orchestration-impact.md`, section 8):

- `claude -p` stops a command after 10 minutes unless the Bash call passes a
  longer `timeout` (up to 2 hours), and stops background work when nothing
  reads the process's output any more;
- Claude Code on the web stops a background command after 30 minutes by
  default, 2 hours at most;
- interactive sessions, including Latch-hosted sessions on a Mac, and plain
  terminals have no limit.

A 900-second wait under a default `claude -p` is therefore stopped before it
can exit 2, and the agent cannot tell "no reply yet" from "my host killed the
wait".

## Decision

Keep the wait loop, its exit codes and the server wait unchanged. Fit the
guidance to the host instead:

- Attach guidance, the orchestration reference, the CLI help, the README and
  the public docs name four outcomes: mail (0), timeout (2), error (1) and
  host termination (any other end, such as a signal or a host notice that the
  command was stopped). Host termination acknowledged nothing; the agent
  reads the inbox once without a wait, then waits again.
- Under `claude -p`, the Bash call passes a `timeout` at least as long as the
  wait (960000 ms for 900 seconds), and whatever started `claude -p` keeps
  reading its output.
- In a Claude cloud session, each wait stays within 1800 seconds by default.
- Interactive, Latch-hosted and terminal waits are unchanged.
- The CLI detects the host from Claude Code's environment (`CLAUDECODE`,
  `CLAUDE_CODE_REMOTE`, an `sdk-*` `CLAUDE_CODE_ENTRYPOINT`) and writes one
  advisory stderr line when the requested wait exceeds that host's default.
  It never shortens the wait or changes the exit code.

The guidance text lives in `packages/core/service/inbox-wait-guidance.ts` so
attach instructions and tests share one definition.

## Consequences

- Headless and cloud waits that follow the guidance end in 0 or 2; a stopped
  wait is recognized and recovered by polling.
- No schema, API or Protocol response changes. Stdout stays the last inbox
  page.
- The host limits are Claude Code behavior and can move; the advisory line
  and guidance must be revisited when they do.
