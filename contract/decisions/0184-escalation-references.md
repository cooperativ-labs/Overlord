# ADR 0184: Escalation references

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.10.0
- Supersedes: none
- Amends: ADR 0177 (escalation text), ADR 0178 (owner message fields)

## Context

ADR 0177 gives every escalated worker question the same fixed human
question, so a worker that escalates two blocking questions produces two
identical human requests. ADR 0178 lets the owner read the private thread,
but only its newest 200 messages, and nothing links a request to its
message. The owner cannot tell which request answers which question.

## Decision

Each escalation receives a stable, server-generated reference, `Q<n>`, where
`n` is a per-mission number stored on the escalated message as
`orchestration_messages.escalation_number`. It is allocated once, under the
escalation's mailbox transaction; on PostgreSQL the mission row lock
serializes allocation and a partial unique index on workspace, mission and
number backs it. A retried escalation replays the original ask and keeps its
reference. The reference is opaque: it never contains or derives from agent
text.

The fixed human question names the reference
("... blocking question Q2 ... Question Q2 is in the private coordination
thread ..."). The created agent request records it in its details and
`AgentRequestDto` adds optional `escalationReference`. The ask event payload
records it next to `agentRequestId`. Notifications, webhooks and the change
feed are unchanged and still carry no text.

The owner view (ADR 0178) adds `escalationReference` and
`escalationRequestId` to every message, null when not escalated. Core
`readOwnerEscalations` returns the caller's own escalated questions of a
mission, oldest reference first, optionally filtered to one agent request.
`GET /api/missions/{missionId}/escalations/{requestId}` returns the one
question linked to a human request, independent of the 200-message window.
Both apply the ADR 0178 owner checks on every call: a browser session
without an API token or project-scoped grant, the orchestration owner,
still an active member whose profile matches. Everyone else, workspace
admins included, gets an empty list or 404, indistinguishable from no
escalation. The response is `private, no-store`, reading stamps no
receipt, and the body is untrusted agent text that clients render escaped.

Answers stay in the existing human request flow. The reference only
identifies; the owner lookup is read-only.

## Consequences

Two escalations from one session read differently everywhere the human
question is shown, including clients that do not know the new field. The
web request card shows the reference and lets the owner open the exact
question; the coordination view marks the same reference on the message.
A later "needs attention" list can reuse `readOwnerEscalations` and the
references. Numbers are per mission, so two missions both have a `Q1`.

## Alternatives considered

A random code would be distinct but harder to say and compare. Per-thread
numbers would repeat across the workers of one mission. Copying a summary
of the question into the request would move agent text into a prompt.
Raising the owner view's window would not link a request to its message.
