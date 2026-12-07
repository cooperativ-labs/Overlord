# ADR 0125: Answer delivery negotiates a state-only Latch snapshot

- Date: 2026-12-07
- Status: accepted
- Contract version: 182.25.0
- Supersedes: none
- Amends: 0065

## Context

`sendLatchMessage` (ADR 0025, ADR 0065) opens Latch's v2 conversation socket.
It reads the server-first snapshot for the `operationEpoch` and the state that
says whether a send is possible. It may also check an earlier attempt's receipt
before deciding to send. It never reads the transcript. Latch's standard first
snapshot still copies and serializes up to a full budget of transcript items for
every delivery.

Latch protocol v2 now offers a negotiated alternative (Latch `ced76d7`).
`GET /v2/capabilities` advertises `features.conversationStateOnlySnapshot`.
A client that adds `initialSnapshot=state_only` to the upgrade gets a first
snapshot with the same generation, revision, `operationEpoch`, state and reason
and no items (`itemsOmitted: true`). Later frames, receipts and operations are
unchanged. A gateway without the capability ignores the parameter and rejects
any unknown value.

## Decision

The runner asks for the state-only first snapshot only when the capabilities
report advertises `conversationStateOnlySnapshot: true`. Otherwise it sends the
standard upgrade unchanged, with no query. It never sends `initialSnapshot=full`
or any other value.

The snapshot handler is the same for both handshakes. It takes the epoch and
state from every snapshot and ignores items. Receipt reconciliation before
dispatch, epoch re-basing, refusal and ambiguous outcomes, treating a `queued`
receipt as delivered, and never resending an uncertain send all keep the
meaning ADR 0065 gives them. So do the loopback, token and conversation-endpoint
checks.

## Consequences

Contract impact: minor. A delivery to a current Latch gateway no longer
transfers the transcript. Older gateways behave as before. REST, database,
CLI, MCP, Mobile and the answer-delivery job shape do not change. Tests run
the accepted, queued, ambiguous, dropped, refused, epoch-change, stale-epoch
and earlier-receipt paths on both handshakes.

## Alternatives considered

- **Always send `initialSnapshot=state_only`.** An older gateway ignores it, so
  delivery would stay correct. Gating on the advertised capability is still
  preferred, because the upgrade then states only what both sides agreed on and
  an older gateway gets exactly the request it was built for.
- **Read state from `state_changed` or a separate status route.** Latch has no
  such route on the conversation socket. The first snapshot is the only
  authoritative source of the operation epoch.
