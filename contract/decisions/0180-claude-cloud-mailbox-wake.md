# ADR 0180: Best-effort Claude cloud mailbox alerts

- Date: 2026-12-17
- Status: accepted
- Amends: 0065
- Related: 0094, 0146, 0173, 0176, 0178, 0179

## Context

The inbox persists worker messages while the coordinator is idle. Claude Code can
queue a cloud follow-up from the signed-in Mac. Repeating the CLI command queues
another turn. The CLI has no conversation-ownership lookup, receipt lookup or
idempotency key. A lost process or reply can occur after Claude accepts the alert.

## Decision

An orchestration may capture a cloud conversation from the live Claude agent
session that the owner authenticated when opening the coordinator. A cloud ID
alone conveys no authority. The coordinator stays bound to that origin session.
Overlord pins one active target owned by that member and accepts execution only
from its native macOS runner. A read-only Claude account probe records a digest
of the signed-in account before the first alert. Sends stop if that account
changes. This binding implements the plan's same-owner intent within the limits
of the Claude CLI. It cannot prove who owns a cloud conversation.

The existing question and completion preferences govern which events get an
alert. The operator can disable both using
`OVERLORD_CLAUDE_WAKE_DISABLED=true`. The coordination off switch also blocks
wake creation and claim. An already authorized invocation can finish.

Each eligible question gets an outbox row with its message ID as the wake ID,
in the same transaction. Final delivery and execution failure enqueue equivalent
content-free intents. The background worker coalesces ready rows for the same
coordinator and queues a distinct, deadline-bound attempt without a mission or
objective. Processing rows retain the attempt link while pending. A queued
attempt can be withdrawn after expiry. A claimed send with a lost result is
uncertain and receives no automatic replay. Clearly unavailable attempts can
retry with bounded backoff. An older runner cannot claim the capability.

The Mac sends one fixed Overlord inbox reminder containing the lead wake ID.
Message text, credentials, decision options and Claude output never appear in
the alert or logs. Wake sends create no mailbox activity, mission event or
webhook. The owner sees alert status alongside independent storage, read and
answer receipts. A successful send means Claude queued the alert.

## Consequences

The inbox works when a provider or runner is unavailable. The owner's native
runner needs a valid Claude sign-in. A running or recently idle conversation
may respond after Claude queues the alert. Reclaimed cloud conversations have
no verified revival guarantee.
