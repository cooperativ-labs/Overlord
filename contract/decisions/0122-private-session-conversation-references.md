# ADR 0122: Persist private conversation references by attached session

- Date: 2026-12-04
- Status: accepted
- Contract version: 182.22.0
- Supersedes: none

## Context

The host trial verified that Codex desktop reopens the exact local native
thread using its private deep link. ChatGPT's redirect evidence did not
establish reliable origin binding. Codex remote and cloud routes also lack
an independently verified reference.

## Decision

Store the canonical `codex://threads/<lowercase-hexadecimal-uuid>` in a
same-workspace child of `agent_sessions`. Derive the current mission, project
and objective through the session. Capture initially admits a live, bound
Codex supervisor channel only when the execution request proves the same
local runner claim and channel creation and attach name the same active
member. The root thread is supplied by the trusted runtime through a future
integration. Attach alone supplies session and launch binding. Capture is
unreachable over HTTP, MCP and protocol commands in this change.

One row per session and kind makes identical retries safe and protects the
original ID, launch target and timestamp from changed retries. Insert and
publish scoped, URL-free invalidation in one transaction. Ended sessions
remain readable through their owner. The dedicated mission-detail GET applies
normal authorization and only projects links for the authenticated attaching
member. Desktop opening also requires the recorded target.

## Consequences

Contract impact: minor. Migrations add empty storage on both adapters. The
detail field is optional. Automation and programmatic user-token callers
receive the ordinary response. The change feed refreshes the mission using
the existing actor and resource scope. Unsupported providers and launch
paths continue to attach as usual.

## Alternatives considered

- A URL on the objective would lose separate launch and session histories.
- Reusing external session identifiers or mission events would mix navigation
  with correlation and expose destinations through broader readers.
- Accepting a URL from generic attach would grant capture authority to text
  without root-thread provenance.
