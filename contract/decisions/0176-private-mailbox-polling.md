# ADR 0176: Ordered private mailbox polling

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.2.0
- Supersedes: none

## Context

A coordinated worker may start after a message arrives or replace its
current attachment. Multiple workers can write to one coordinator inbox.
A cursor must never skip an earlier stored message because it committed
after a later one.

## Decision

Adopt the storage and polling provisions of proposed ADR 0174 alongside
worker succession from ADR 0175. Keep one counter on the orchestration row
and serialize both directions under that lock. PostgreSQL holds row locks
until commit. SQLite acquires its write lock before reading mailbox state.
The endpoint and immutable operation digest preserve retry results through
key rotation and worker replacement. Explicit acknowledgements, first
recipient fetch and linked answers have separate receipts.

Validate the current binding and originating member on every poll. Sign
cursors with server-owned material and scope them to the participant,
operation, workspace, mission and binding. A coordinator's private status
adds only count and high water. Legacy status cursors keep their scope.
Close preserves history and revocation immediately cuts access.

Use the request's terminal state and timestamps to project whether pending
worker mail has become undeliverable. Read through the mission for project
scope. Cascade message deletion through the orchestration on mission or
project deletion. Account deletion removes credentials and author-session
links while retaining history for a surviving mission. No generic event,
feed, search, log, prompt or webhook contains message content.

## Consequences

Concurrent sends to the same coordinator may briefly wait for the mailbox
lock. Wait intervals run outside transactions. Polling supports offline
recipients and requires no runner or provider wake capability.

## Alternatives considered

Allocating from a PostgreSQL sequence could let a higher number commit
before a lower one. Locking each worker independently has the same
failure for the coordinator inbox. Copying project IDs would require an
extra update step during mission moves.
