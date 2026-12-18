# ADR 0187: Coordinator delivery completions

- Date: 2026-12-18
- Status: accepted
- Amended by: 0188
- Contract version: 189.14.0
- Related: 0075, 0175, 0176, 0177, 0179, 0180, 0181, 0186

## Context

A delivery could alert a coordinator in Claude cloud or Latch to check its
inbox, but the inbox held nothing about the delivery. Every other coordinator
had to poll mission status and work out which run had finished.

## Decision

**Store the completion in the existing inbox.** The inbox already gives durable
storage, waits, unread counts, acknowledgement and recovery after a disconnect.
Write the message in the delivery transaction, so it exists exactly when the
delivery does.

**One per execution.** Use the locked set of requests that the delivery seals
(ADR 0175) and write one message for each, to the coordinator that owns it. A
retry replays the stored receipt, and a later delivery finds the request sealed.
No new uniqueness rule is needed.

**Only Overlord can assert a delivery.** Mailbox kinds are open, so a worker can
send one called `completion`. The proof is the `completion` field, derived from
an operation ID prefix that agents cannot send. Nothing else writes it: session
end, a finished harness turn and progress updates are not deliveries.

**Quote the summary, capped.** The coordinator can then often decide whether to
read the report at once. Any mission reader can already read that summary. The
body stays untrusted.

**Keep existing alerts and preferences.** Claude cloud and Latch alerts stay opt-in
through `completion`, because an alert starts a turn in the owner's conversation.
They stay content-free and best effort.

**Record it whatever the coordination state.** Closing, revoking or switching off
coordination must not lose the result of work already running. The read path
keeps its own checks.

## Deferred

Failed, cancelled and expired executions write no message. Several code paths
end a request, some without a coordinator lock, and an expired lease is only
derived at read time. `mission-status` reports these states. A failed launch can
still send its existing alert while the inbox is empty.

## Consequences

Contract impact: minor. The field and the message are additive. No migration.
Executions delivered earlier get no completion.

A CLI `--wait-for` now ends when a worker delivers. Coordinators must acknowledge
completions, or the next wait returns at once.

## Alternatives considered

A separate completion table or event stream would duplicate the inbox's
receipts, waits and authorization. Deriving completions from `deliveries` at read
time would need its own acknowledgement state. Reserving the `completion` kind
would reject messages that are valid today.
