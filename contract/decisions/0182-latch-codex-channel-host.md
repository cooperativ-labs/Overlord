# ADR 0182: Latch Codex channel host

Date: 2026-12-17
Status: accepted
Supersedes: none
Contract impact: minor

## Context

The prompted Latch TUI owns its first turn. Starting another client that also
submits the objective risks duplicate work. Forwarding a recorded decision as
terminal input would bypass the request's lifetime and identity.

## Decision

Offer a headless Latch host for qualification on an explicitly selected
app-server launch. Latch runs one qualified private Codex server and forwards
WebSocket bytes on owner-only Unix sockets. Each client connection gets a
separate upstream connection. Latch neither interprets nor retries decisions.
The attached terminal resumes the channel client's thread.

Overlord owns objective binding, the launch credential, authorization, cards,
history, thread recovery and shutdown policy. Retain ADRs 0091, 0092 and 0094,
including hook suppression, user review, launcher-only one-shot permissions,
first-answer reconciliation and structured question answers through the waiter
only. A server exit ends its host. The supervisor replaces the pair within its
existing restart budget and imports history using stable event identities.

## Consequences

The default supervisor and standard prompted Latch launches remain available.
This path makes no Hub queue or mailbox capability claim. Qualification must
cover that integration before switching defaults. A missing or incompatible
host fails the selected launch. No new backend, mobile or database surface.

## Alternatives considered

Mirroring cards from a second observer would introduce another decision writer
and require independent reconciliation of child events and lease expiry.
