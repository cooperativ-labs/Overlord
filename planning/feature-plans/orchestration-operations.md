# Agent coordination operations

Step 1 of [the plan](agent-orchestration.md), 2026-12-17. Contract impact: patch
for the conformance correction only. These proposed extensions take effect
with their respective implementations. See [authority and permissions](../../contract/decisions/0173-coordinator-identity.md)
and [mailbox and succession](../../contract/decisions/0174-request-mailbox.md).

## Source trace at 14acc2fe

Paths below are relative to the repository root.

| Path | Observed behavior and integration decision |
| --- | --- |
| `backend/execution/launch.ts`, `packages/core/service/launch-objective.ts` | Run and agent launch share the transaction. Preserve permission checks, mission → queue → objective locking and agent queue pauses. ADR 0172 is present. Reuse and `mission-status.ts` filter runner jobs via `launchRequestSql`. |
| `backend/protocol/agent-launch.ts` | Single has no operation ID. Batch validates first, then transacts per item. Key lookup is workspace scoped by operation and objective. A keyed non-live request can have outer outcome `launched`. Read nested request status. Never interpret replay as a fresh insertion. |
| `packages/core/service/launch-objective.ts`, `cli/src/commands/runner.ts` | Inline creates a delegated lease without a runner. Keyed live inline retry can renew it. Preserve expired delegation refusal. Runner launches carry the request ID. |
| `packages/core/service/protocol.ts`, `execution-requests.ts` in that directory | Both attach branches call `linkExecutionRequestToSession`. Unpinned discovery can bind a live delegation. Terminal runner requests can yield null while attach succeeds. An explicit second binding conflicts. Existing-key reattach calls the linker outside the new-session transaction. Wrap mailbox validation and pointer changes together and consult the stored association first on successor reattach. |
| `packages/core/service/protocol.ts` | Delivery stamps `ended_at` and supports receipt replay. `resumeFollowUp` creates a session without a request parameter. Add explicit history selection there. A live update with follow-up intent is separate. Neither path implies a new launch. |

## Shared wire rules

Use hyphenated Protocol names below, CLI kebab-case flags, and MCP
`overlord_` plus the name with underscores through both MCP surfaces.
Existing commands inherit all inputs, outputs and failures from
[the registry](../../contract/protocol-commands.yaml) except the additions
below. No changes without opt-in or a verified association. New commands
require `missionId` (existing mission ref) and authenticated membership.
IDs are opaque nonempty strings, times UTC ISO 8601, counts nonnegative
integers, sequences decimal strings starting at 1 (0 for empty high water).
`?` means omitted when absent. Reject unknown inputs on new commands.
`actor` expands to exactly one of `coordinatorKey` or `sessionKey`.
`operationId` for new commands is 1–128 ASCII letters, digits, underscores
or hyphens. CLI accepts secrets via the private cache, bodies via
`--body-file PATH` (including `-` for stdin). Never echo rejected values.

Common errors use the existing error envelope and stable code. Validate
shape (`400 invalid_input`), login (`401 unauthenticated`), membership,
grants and automation (`403 permission_denied`), then credential and
relationship. Unknown, wrong-kind, rotated or ended keys give
`401 invalid_key`, expired authentication gives `401 credential_expired`.
An otherwise authorized owner presenting a revoked key or a linked worker
gets `403 orchestration_revoked`. Hide unrelated IDs, mismatched origins
and guessed recipients behind `404 not_found`. Displaced sessions get
`403 mailbox_replaced`. Recheck after each wait before returning any data.
No independent orchestration or message expiry. New writes to closed
orchestrations fail `409 orchestration_closed`. Check lifecycle after
authorization and successful send replay lookup. Revocation always wins.

## Delegation

- `open-orchestration(sessionKey?, operationId, notifications?)` →
  `{orchestrationId, coordinatorKey, generation, capabilities:["polling"]}`.
  Notifications is `{questions:boolean, completion:boolean}`, both false
  by default. No dispatch in polling. Origin must be live. Matching unused
  replay rotates under ADR 0173. Changed input gives `409 operation_conflict`,
  used/reissued gives `409 owner_reissue_required`, closed or revoked gives
  the common lifecycle error.
- `close-orchestration(coordinatorKey)` → `{orchestrationId, closedAt}`.
  Repeat returns the original time. History remains readable.
- `launch-objectives` adds optional `coordinatorKey`. Validate before any
  item and again inside each transaction. If authority changes mid-batch,
  retain committed results and reject remaining items with existing reason
  `permission` and optional `coordinationError` carrying the common code.
  Set orchestration only on new inserts. Only matching items with a request
  return optional `coordination:{orchestrationId,executionRequestId,requestStatus}`
  with actual persisted status. Preserve ADR 0170 outcomes, including
  `already_active` and all rejection reasons. A lapsed inline replay retains
  `delegation_expired`. Never renew a different coordinator's lease via a
  coordinated retry. No key on single launch, Run or queue commands.
- `attach` uses existing `executionRequestId`. For succession add optional
  `mailboxSuccessor:{previousSessionId,replaceLive?}` with explicit request
  and a fresh session only. Default false. Require matching predecessor
  under lock, else `409 stale_binding`. Live without explicit replacement
  gives `409 execution_request_already_linked`. Dead requests reject
  succession as below. Ordinary attach retains all current outcomes,
  including `execution_request_mismatch` and `delegation_expired`.
  `resume-follow-up` adds optional `historyExecutionRequestId` for a
  delivered request of that objective, otherwise `409 history_unavailable`.
  Both return optional `coordination:{executionRequestId,threadId,mode,unreadMessages?}`
  only for eligible holders. Mode is `active`, `closed` or `history`.
  Omit counts until polling ships and for history. Return no body.
  Ordinary check-ins and attach still succeed without mail after revocation.

## Polling

A message is `{messageId,threadId,executionRequestId,sequence,from,to,kind,body,
needsReply,blocking,inReplyTo?,storedAt,fetchedAt?,acknowledgedAt?,answeredAt?,
answerMessageId?,escalatedAt?,undeliverableAt?,transport}`. Endpoints are
`"orchestrator"` and the worker request ID. Transport starts as `[]`.
Future entries are `{wakeId,attemptId,previousAttemptId?,at,state}` with
state `queued|accepted|refused|unavailable|uncertain`. Never infer a read,
answer or authority from transport. Show sender and escaped, untrusted text
only in authorized reads. No executable directives or approval semantics.

- `send-message(actor,operationId,to,kind,body,inReplyTo?,needsReply?,blocking?)`
  → `{messageId,threadId,storedAt}` after commit. Body is 1–8192 UTF-8 bytes,
  nonblank, else `400 invalid_input` or `413 body_too_large`. Kind is a
  nonempty string up to 64 bytes. Render unknown kinds as notes. Recognize
  `note`, `question`, `answer`, `guidance` and `intervention_request`.
  Flags default false except questions default to needing a reply. Blocking
  requires a worker question needing reply. Answer requires an opposite-side
  reply target needing reply and cannot itself need reply. All reply targets
  must be in this thread, else `400 invalid_reply` after visibility checks.
  First answer wins, else `409 already_settled`. Identical replay returns
  the stored receipt, changed digest gives `409 operation_conflict`.
  Apply configurable per-principal limit (default 60 new sends per minute,
  `429 rate_limited`). Accept queued, claimed, launching, live delegated
  and launched requests until sealed. Expired including unswept gives
  `409 request_expired`. Failed, cleared, cancelled, delivered or superseded
  gives `409 request_dead`. History holders can only call thread, otherwise
  `403 history_only`.
- `inbox(actor,cursor?,limit?,waitMs?)` →
  `{messages,nextCursor,outstandingCount}`. Read unacknowledged deliverable
  incoming messages in ascending sequence after cursor, from zero initially.
  Count all such outstanding messages, including earlier pages. Limit 1–50
  default 50. Wait integer 0–5000 ms default 0. Timeout returns empty page
  and unchanged position. Advance only through returned rows. Restart without
  cursor to recover unacknowledged pages.
- `ack(actor,messageIds)` → `{acknowledgements:[{messageId,acknowledgedAt}]}`
  in input order for 1–50 distinct IDs. Recipient only. Unknown or unauthorized
  member of batch gives `404 not_found` with no writes. Preserve first times.
- `thread(actor,threadId,cursor?,limit?)` → `{messages,nextCursor}`, both
  directions including acknowledged and undeliverable rows in sequence order,
  same bounds, null cursor at end. History mode never records fetch or ack.
- `mission-status` adds optional `coordinatorKey` and, only with it,
  `coordination:{unreadMessages,latestInboxSequence}`. Hash these fields
  into the scoped snapshot. Preserve legacy cursors in legacy scope.
  Bind opaque authenticated cursors to operation, principal, workspace,
  mission, endpoint, credential generation or session binding, and thread
  where applicable. Wrong scope, tampering or expiry gives `400 invalid_cursor`.
  New polling cursors expire after 24 hours. Restart from a fresh page.
- CLI `inbox --wait-for Ns` takes integer seconds 1–86400 instead of
  `waitMs`. Loop with remaining deadline capped at 5000 ms per call,
  no model invocation. Return the inbox shape, exit 0 on mail, 2 on
  timeout, 1 on error. Never advance an acknowledgement implicitly.

## Check-ins, escalation and owner view

- `update` and `heartbeat` add optional `unreadMessages` (outstanding count).
  `deliver` adds optional `coordinationWarning:{code:"unanswered",count}`
  for coordinator questions needing reply without an answer. Persist with
  the replay receipt. Do not block delivery. Show unresolved marks to owner.
- At storedAt + 900 seconds, a waiting worker calls existing `ask` with
  optional `blockingMessageId` and a fixed human question directing the
  owner to the private thread. No copied text. Under the question lock
  validate eligibility (`409 escalation_not_due` if early), create at most
  one human request, return its ordinary result on retry and stop as today.
  Once escalated the human flow owns resolution. Late agent answers get
  `409 already_settled`. If the coordinator answered first, escalation gets
  that same error and creates nothing. Only human resolution stamps the
  human answer time. A due background job without a worker escalation or
  answer sends one content-free owner notice, never a decision. Deduplicate
  by question ID and recheck state before notification.
- Web only, relative to `/api/missions/{missionId}/orchestrations`.
  GET collection → `{coordinated:boolean,orchestrations?:[{orchestrationId,
  generation,state,threadIds}]}`. Include only owned entries with current
  access, omit list for others. State is `open|closed|revoked`.
  GET `/{id}/threads/{threadId}` with optional cursor and limit returns
  thread shape without receipt mutations. Owner reads require current
  mission visibility and original membership. Mutations also require launch
  authority. POST `/{id}/reissue` with `{generation}` returns open shape,
  stale generation gives `409 stale_generation`. POST `/{id}/revoke` with
  `{}` → `{orchestrationId,revokedAt}`, same time on retry even after close.
  Non-owner targeted requests give `404 not_found`. No key required for
  these owner actions. Ship OpenAPI alongside routes.

## Verification record: background wait and an idle Claude Code conversation

Objective coo:1539.zjdd, 2026-12-17, Claude Code 2.1.351 (`claude -p
--input-format stream-json --output-format stream-json`, Linux cloud
container, no MCP servers, Bash allowed). One user turn asked the model to
start `sleep 20 && echo WAKE-MARKER-7` as a background Bash command and end
its turn. The turn ended with result `waiting`. No further user input was
sent while stdin stayed open. When the command exited, the CLI emitted a
`task_notification`, started a new model turn without user input, read the
output and answered `woke WAKE-MARKER-7 seen`.

Result: a background command does resume an idle Claude Code conversation
while its process is still running. So a worker can run
`ovld protocol inbox --wait-for 900` in the background, end its turn and be
woken by the exit. Untested: the interactive terminal UI, a conversation
whose process has exited or been closed, Claude Code on the web after the
browser closes, and the 15-minute duration. Those remain open for step 6.

## Owner view query budget

Objective coo:1539.jjk3, 2026-12-17. Contract impact: none.

`readOwnerCoordination` (polled every 15 seconds by `useMissionCoordination`)
used to run 3 queries plus 3 per thread (4 when a thread passed the
200-message window). It now runs at most 5 queries per refresh, whatever the
thread count: coordination flag, owned orchestrations, their requests, one
window-function query for every thread's newest 200 messages with its total
and unresolved counts, and one window-function query for every thread's latest
completion alert. Counting runs over the thread index; full rows and bodies
are read only for visible messages. On PostgreSQL the request and objective
sets are `MATERIALIZED` so a cold planner cannot loop index scans per
message. The response is unchanged: ordering, omitted and unanswered counts,
wake states, escalation fields, owner-only access and stamp-free reads. The
polling cadence is unchanged.

Measured with a throwaway harness that seeded one orchestration per mission,
two of three threads with a question and a note, message and completion
wake rows in every wake state, and one thread of 207 messages. Each row
compares the old and new implementation in the same transaction, median of
15 reads, local SQLite and PostgreSQL 16. Responses were deep-equal at every
size, for the owner and for non-owner callers.

| Threads | Queries old → new | SQLite ms old → new | PostgreSQL ms old → new (analyzed) | PostgreSQL ms old → new (never analyzed) |
| ------- | ----------------- | ------------------- | ---------------------------------- | ---------------------------------------- |
| 1       | 7 → 5             | 1.9 → 2.7           | 3.9 → 5.5                          | 5.2 → 9.7                                |
| 10      | 34 → 5            | 4.2 → 2.8           | 20.5 → 8.0                         | 17.9 → 10.4                              |
| 100     | 304 → 5           | 31.5 → 4.4          | 125.1 → 9.7                        | 210.2 → 38.5                             |

Deviations: with one long thread the new read is 1–4 ms slower, because it
numbers all of that thread's messages instead of stopping at 201. Without
`MATERIALIZED`, a never-analyzed PostgreSQL schema planned the 100-thread
read at about 340 ms; the fence keeps it at 38 ms. The Needs attention read
(`readOwnerAttention`) measured 1–8 ms at 100 threads on both databases. It
already uses the `(workspace_id, mission_id, escalation_number)` index
prefix, so no index was added. The conformance suite asserts that one
thread and twelve threads cost the same number of queries, at most 6.
