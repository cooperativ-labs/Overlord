# ADR 0123: Capture the attached local Codex root from its supervisor

- Date: 2026-12-04
- Status: accepted
- Contract version: 182.23.0
- Supersedes: none

## Context

The host trial confirmed that the local macOS Codex handler can reopen a
supervisor-owned thread after its app-server exits. Generic protocol aliases
are intended for correlation and can come from ambient or mutable state.

## Decision

An Overlord-owned private app-server on macOS reports its root before the
first turn. The CLI uses the matching root shell identity and launch
binding to attach, then writes an owner-only receipt containing only the
resolved session UUID. Capture also requires disabled Codex remote control,
the console user's default profile, the official handler, and an exact
thread/read result backed by a readable rollout in that user's store.

The existing channel-authorized heartbeat accepts an optional structured
capture report with the thread, session and device fingerprint. The
backend verifies the channel, session, attaching member, thread alias and
runner-claimed device before deriving and storing the destination. A
successful report returns a boolean. Replays preserve the first reference.
An ineligible report does not affect the ordinary attach or lease.

## Consequences

Contract impact: minor. Older agents and backends can keep using ordinary
heartbeats and attaches. A new CLI needs the exact root identity in its own
environment to create a receipt. Hosted MCP, profile overrides, SSH launch
environments, and unverified cloud routes produce no link. The app-server
environment and native hook permissions inherit no new credentials.

## Alternatives considered

- Generic attach flags and the most recent local rollout do not associate
  the tool call with a particular native thread.
- An attach callback over a user-authenticated route would expand the
  supervisor's credentials beyond its existing channel scope.
