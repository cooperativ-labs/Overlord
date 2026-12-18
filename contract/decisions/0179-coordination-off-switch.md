# ADR 0179: Coordination off switch

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.5.0
- Supersedes: none

## Context

Plan step 5 of mission coo:1539 releases polling coordination for the
owner's own use. The plan's recovery rules ask that new orchestration
creation can be disabled separately while workers finish normally, with
the inbox kept readable and additive data retained. ADRs 0173 to 0178
offer per-orchestration close and owner revocation, but no way for an
operator to stop all new coordination on a backend at once.

## Decision

The backend reads `OVERLORD_COORDINATION_DISABLED` on every new
coordination write. `true` or `1` turns coordination off; anything else
leaves it on. The check runs after authentication, authorization and key
checks, so callers without access still get their ordinary errors.

While it is off, opening an orchestration, a coordinated
`launch-objectives` and a new `send-message` from either side return 503
`coordination_disabled`. A coordinated batch is refused before any item
launches. An item reached after the switch turns on mid-batch is rejected
with reason `permission` and the same `coordinationError`, leaving
committed items in place. An identical replay of a stored send still
returns its receipt, so a client retrying a lost response does not see a
false failure.

Reads and lifecycle actions stay available: inbox, acknowledgement,
thread, close, coordinator mission status, owner inspection, reissue and
revoke. Attach, check-ins, delivery and its warning, escalation of a
stored blocking question and the idle owner notice are unchanged, so
running workers finish normally. Launches without a coordinator key,
human Run, queues, human decisions and the announcement board are not
affected. Nothing is deleted or rewritten.

## Consequences

An operator can stop the feature during an incident and keep every thread
readable. While it is off, a worker cannot reach its coordinator through
the mailbox and should use the human question flow. Clearing the variable
and restarting restores coordination with all state intact. The switch is
per backend process, so every instance of a deployment needs the same
value.

## Alternatives considered

A workspace setting would need a migration, a REST surface and an owner
decision about who may flip it. Revoking every orchestration would cut
access to history and is not reversible. Refusing reads as well would
strand unanswered questions and contradict the plan's rule that the inbox
stays readable.
