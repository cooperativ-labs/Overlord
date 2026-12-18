# ADR 0174: A durable mailbox for each coordinated request

- Date: 2026-12-17
- Status: proposed
- Contract version: pending acceptance with implementation
- Supersedes: none

## Context

A worker can attach after mail arrives, lose its session key or deliver while
a question is open. A latest-status snapshot can collapse multiple sends.
The original launch binding already serves runner recovery and diagnostics.

## Decision

Use [0173](0173-coordinator-identity.md) for all principals and the
[operation definitions](../../planning/feature-plans/orchestration-operations.md)
for polling. Add indexed nullable `execution_requests.orchestration_id` on
insert only and `agent_sessions.execution_request_id` for mailbox association.
Leave historical rows null. One coordinated request has one thread, using
the request ID as thread ID. No authorization derives from that ID.

### Succession

Under a request lock, maintain a current mailbox session pointer and monotonic
binding generation on the request. Retain historical session references.
Never rewrite `launched_session_id` for succession. Require the exact mission,
workspace, objective, requester and owner on both sides of the binding.

1. Initial attach uses the existing validated link, including ADR 0171's
   unpinned reservation discovery. Only the authenticated requester gets the
   pointer. A different member can bind under ordinary rules without mail.
   Reattach with the same live key reuses its pointer and never claims a
   different mailbox. Recheck the pointer even if launch linkage succeeds.
2. A new qualifying attach naming the exact coordinated request may succeed
   an ended holder. For a live holder require explicit replacement naming the
   current session. Compare under lock and move the pointer once. If no holder
   qualified, protect the original launch session as predecessor and never
   replace another member's live session. Apply all ordinary execution guards.
   For this opt-in path only, verify the existing launch link separately and
   skip a second launch link. Never pass an unpinned fallback to the linker.
3. Two open sessions confer one mailbox. A loser has no mail even if still
   authorized for ordinary work. Replacement invalidates waits, cursors and
   routes immediately. A displaced session cannot reclaim through reattach.
   Unacknowledged mail remains pending under the same IDs. Silence alone
   never releases the pointer.
4. Serialize delivery with sends. Record request completion even if the
   launch row stays `launched`. Ended keys have no access. A valid new
   follow-up explicitly naming that delivered request can inherit history
   only. Neither resumption nor an in-session follow-up restores sends.
   Apply the same single-holder rule. A new execution starts empty.
5. Hold mail while viable and unbound. Expiry (including unswept lease),
   failure, clearance, cancellation, delivery or supersession seals the
   request. Mark pending worker mail undeliverable, retain prior receipts
   and coordinator inbox, and suppress wake. Never forward mail.

### Persistence and ordering

Use additive migrations and generated types on both engines. Carry workspace
and mission on all new rows. Resolve project through the current mission.
Use composite references where possible and validate the full parent chain
inside each write transaction on both engines, including SQLite upgrades
without rebuilding existing tables. Keep history through project moves,
closure and revocation. Delete with the mission including counters, receipts,
routes and jobs. Include account deletion in cleanup, revoking credentials
and removing personal links without transferring authority or prematurely
deleting a surviving mission's history. No independent message TTL.

Store immutable `orchestration_messages` with the wire fields, tenant,
orchestration, request, authenticated worker session where applicable,
operation ID and canonical payload digest. Keep receipt times and answer
link separately mutable. Unique sender endpoint plus operation ID within
the orchestration identifies retries across key rotation and session changes.
Worker endpoint includes request ID. Compare digest over target, kind, exact
body bytes, reply ID and normalized flags. Serialize duplicate checks before
allocation. Keep deduplication for the life of the message.

Use one transactional counter per orchestration, locked before the request
and message rows, after existing mission/queue/objective locks when needed.
PostgreSQL locks the counter row FOR UPDATE through commit. SQLite takes
the write lock before reading it and retries a busy transaction as a unit.
Increment and insert atomically. This sequence orders both directions and
all workers. Index uniquely by orchestration and sequence, also by recipient
endpoint and sequence and by request and sequence within the orchestration.
Filtered gaps are safe because no earlier insert can commit later.

Reading never acknowledges. Record first authenticated fetch separately
from explicit recipient acknowledgement and a linked answer. Lock the whole
ack batch in sequence order and validate all before mutation. Serialize
answers against escalation and human resolution. A delayed transport result
cannot reverse any receipt. Keep content exclusively in private storage and
authenticated message reads. No prompts, events, feeds, logs, webhooks,
search, summaries or general artifacts. Render escaped agent text.

## Consequences

One busy worker can delay another's insert briefly. Keep waits and transport
outside locks. Polling survives offline recipients. Future wake intents commit
with messages and carry opaque references only. No retired input queue or
change to human authority. Accept relevant provisions alongside each slice.

## Alternatives considered

Database sequences alone allow a later commit to appear behind a consumed
cursor. Per-worker locks have the same defect for the coordinator. Routing
by objective would leak old questions into a new execution.
