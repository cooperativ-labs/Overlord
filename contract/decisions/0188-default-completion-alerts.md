# ADR 0188: Default completion alerts for reachable coordinators

- Date: 2026-12-18
- Status: accepted
- Contract version: 189.15.0
- Amends: 0186, 0187
- Related: 0180, 0181

## Context

A keyless launch opened a coordinator without its origin. Even a reachable
coordinator had to poll unless it explicitly opened with both an origin and
a completion preference.

## Decision

Use the explicit open path for both launch forms. Accept the caller's live
session key and apply the same member, mission and workspace checks. Guessing
from the latest session could wake another conversation. Store completion
enabled by default with a verified origin. Resolve reachability at wake time
because a runner can reconnect. Questions remain opt-in. The existing
completion preference also governs failed-launch alerts.

Keep stored booleans. Prior omission and explicit false are indistinguishable,
so backfilling would override opt-outs. Accept the old normalized false digest
on omitted replay without updating it. Create a new coordinator to change settings.

Mark accepted delivery in the private wake payload. Carry that bit through
account discovery and retries. If any grouped row marks delivery, send fixed
delivery guidance. Waiting for all siblings could hide a result requiring
intervention. Keep the existing five-second grouping, claim checks and
independent per-execution inbox records.

## Consequences

Contract impact: minor. No migration or new permission. Older runners still
send a generic inbox reminder. A reminder can start a turn, so callers may
disable completion alerts explicitly. No delivery content goes to the runner.

## Alternatives considered

A separate preference for automatic launches would duplicate routing policy.
Enabling every stored coordinator would start unwanted turns for owners who
explicitly disabled alerts.
