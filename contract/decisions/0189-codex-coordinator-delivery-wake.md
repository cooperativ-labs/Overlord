# ADR 0189: Delivery wakes for verified Codex coordinators

- Date: 2026-12-19
- Status: accepted
- Amends: 0181, 0188
- Related: 0182, 0187
- Contract impact: minor

## Context

A loopback MCP Events prototype used Codex app-server to start a turn in an
idle thread. The hosted Overlord gateway did not expose MCP Events, and the
prototype had no provider-side arbitration with an active turn. Latch has
that arbitration for qualified hosted Codex threads.

## Decision

Use the Delivery transaction's existing completion intent. Resolve the
destination from the coordinated request and its owner's Protocol origin.
Codex CLI attach inside Latch records the matching root thread and registers
the thread against the Protocol session key and Latch observer on that Mac.
The runner rechecks that registration even when the origin has a launch
mapping. A reattach cannot move an existing registration to another thread.

The runner sends a fixed reminder with the mission and orchestration IDs via
Latch's qualified after-turn queue. The coordinator reads and acts on its
inbox using the existing authorization. No worker summary, credentials or
decision instructions enter the wake payload. Delivery replay uses the same
receipt, and ambiguous turn admission is never replayed automatically.

## Consequences

This route requires a compatible Latch-hosted Codex conversation and its
owner's native Mac runner. The attaching CLI needs access to its local
Overlord credential cache and the owner-only wake registration directory
under the Latch home used by the runner. Ended or unverifiable origins, and
sessions on the separate Overlord Codex app-server channel, recover through
the inbox. The route adds no callback, subscription, database migration or
REST endpoint.
