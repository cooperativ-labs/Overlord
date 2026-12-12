# ADR 0146: Retire the session-input queue

Date: 2026-12-11
Status: accepted
Amends: ADR 0054 (input tombstone), ADR 0087 (Claude Stop), ADR 0088 (headless wait), ADR 0090 (Antigravity hooks), ADR 0091 (Codex injection), ADR 0094 (closed inputs)
Amended by: ADR 0148
Contract impact: major

## Context

The HTTP enqueue operation unconditionally returned 410. The only other queue producer
and the cancellation function were called exclusively by tests. The desktop SPA had no
reader for the queue. The native Swift app had no endpoint caller. Adapter claims therefore
polled a queue with no producer.

## Decision

- Remove the human list and enqueue operations, the adapter claim and outcome operations,
  and the `ovld inputs` and `ovld agent-session inbox` commands, including retired routes.
- Drop `agent_session_inputs` with the next forward migration in SQLite and PostgreSQL.
  Earlier migrations keep their checksums. Historical change-feed rows age out under the
  existing retention policy.
- Remove the `inject.*` capability IDs and tier 3. Tier 2 remains the highest qualification
  for adapters that can answer requests. Regenerate the API and connector projections.
- Claude and Antigravity Stop hooks go directly to the once-per-objective delivery reminder.
  Claude still defers the reminder while background subagents run. Codex retains its request
  waiter, launch and recovery turns, interrupt and conversation capture. OpenCode retains
  observation and permission handling. Send ordinary follow-ups through the attached terminal.

## Release and compatibility

Ship the backend, migration, CLI, web app and connector bundle together. Drain older backend
replicas before the PostgreSQL migration because their channel-end transaction still updates
the table. An older client calling a retired operation must update to the matching release.
The current native mobile app has no queue endpoint caller. This change uses the mission's
existing unreleased contract major.
