# ADR 0181: Live Latch mailbox alerts

- Date: 2026-12-17
- Status: accepted
- Amends: 0065, 0180

## Context

The same owner may run several coordinators and workers on different Macs.
A terminal identifier cannot establish ownership, and an inbox request can
change hands while a job waits. A Conversation Hub snapshot may still report
idle briefly after the process stops.

## Decision

Use the existing private outbox and mission-less native runner request.
Group by orchestration and a digest of the complete destination. Pin the
session and generation when storing a question for either endpoint or a
completion for the coordinator. Keep the existing question and completion
preferences. Never fall back from Claude cloud to another conversation.

Use a launch mapping only on its claiming target and when correlated with the
attached session. For manual sessions the attaching CLI records a local
registration indexed by a domain-separated digest of the session key hash.
Registration requires a matching native observer binding. The owner's native
runner verifies file ownership, the observer's current native ID and connector
and the running terminal on the original device. This is same-account trust,
not isolation from processes with the same login. Neither native nor Latch
identifiers alone authorize delivery.

Recheck the current binding and access at dispatch, claim and via the claimed
request's launching transition just before sending. On a changed binding,
pending request, expired deadline or changed operation epoch, send nothing.
After final authorization an in-flight operation may finish. Never steer,
resolve an approval, resume a session or replay an ambiguous send.

Use the Hub's per-session afterTurn capability for Codex and any busy send.
An accepted alert may have been held. Preserve that fact separately from the
existing receipt and all read, acknowledgement and answer states.

## Consequences

Older runners cannot claim the new operation. Missing local registration,
unsupported Codex and Overlord's Codex app-server channel retain polling.
A missing or incompatible observer sidecar disables manual alerts. Updating
the backend, CLI and native runner enables the feature without a schema migration.
