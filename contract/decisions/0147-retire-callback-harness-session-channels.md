# ADR 0147: Retire callback-harness session channels

- Date: 2026-12-11
- Status: accepted
- Contract version: 184.0.2
- Amends: ADR 0087 and ADR 0088

## Context

Neither CLI launch caller passed a channel to a callback harness. The mission-level
mint endpoint always returned 410. Only Codex app-server launch mints a credentialed
channel, through the objective endpoint. Protocol questions can open a correlation-only
channel for Latch answer delivery.

## Decision

Retire the callback event, request and bind commands, the Claude launch-time decision
hook and hook tool, and the callback decision codec declarations and interpreter.
Remove the retired mission mint endpoint. Keep callback and extension hooks for
mission lifecycle and local change capture. Derive a live interaction tier above
zero only for control-plane integrations with executable evidence.

## Consequences

The callback harness owns its native tool approvals. Codex app-server approvals,
questions, events, channel attach and terminal attach continue through the existing
supervisor and scoped REST routes. Protocol question delivery through Latch continues.
The desktop and native mobile app use the shared human request surfaces and require no
client changes. There is no data migration. Refresh connector bundles after upgrading.

## Alternatives considered

Minting channels for hook-driven launches would have introduced new approval controls
and failure behavior. The owner chose to preserve native approvals and remove the
unreachable implementation.
