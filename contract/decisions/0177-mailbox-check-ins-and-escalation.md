# ADR 0177: Mailbox check-ins and blocking question escalation

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.3.0
- Supersedes: none

## Context

ADR 0176 stores private coordinator mail, but a busy worker only sees it
when it polls. Settled decisions Q4 and Q6 of mission coo:1539 require a
warning when a worker delivers with a coordinator question unanswered, and
escalation of a blocking worker question to the human after 15 minutes.
Message text is untrusted agent content and must not reach prompts, events,
notifications or human requests.

## Decision

Ordinary check-ins report the mailbox. `attach`, `update` and `heartbeat`
return an optional unread count for the current mailbox holder only. Attach
adds fixed check-in guidance. The CLI `inbox --wait-for` loops the bounded
server wait without model calls and uses distinct exit codes for mail and
timeout.

Escalation reuses the existing ask flow. A worker escalates its own blocking
question with `ask --blocking-message-id` after 900 seconds. The server
replaces the question with fixed text and validates eligibility under the
same mailbox lock that serializes coordinator answers, so the first answer
wins. An escalated question accepts no agent answer, and only the human
resolution of the created request stamps the answer time.

An idle worker cannot escalate. A durable `worker_jobs` check runs 60 seconds
after the question becomes due. Without an answer or escalation it sends the
coordination owner one `agent_question` notification for the objective. It
records the notice to deduplicate and never creates a decision. The existing
notification catalog and dispatcher are reused, so no vocabulary changes.

Delivery counts coordinator messages that still need a reply and adds a
warning to the accepted result and receipt. It never blocks delivery.

## Consequences

Escalation and notice exist only for blocking worker questions. MCP workers
have no ask tool and are told to ask the user in their conversation. Their
escalation does not settle the stored question. The human answer arrives
through the existing request flow, and the owner reads the question in the
private thread.

## Alternatives considered

A new notification type would change the REST notification vocabulary that
mobile clients decode. Copying the question into the human request would
move untrusted text into a prompt and mission event. A server-side escalation
without the worker would create a decision the worker cannot receive.

## Amendment (ADR 0184)

The fixed question now names a server-generated per-mission reference
`Q<n>`, so two escalations never read the same. It contains no agent text.
