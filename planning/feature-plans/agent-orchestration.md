# Coordinating Overlord agents across conversations

**Mission** coo:1539 · **Status** Reviewed, product decisions settled, 17 December 2026. Not started
**Decision record for this review** Mission artifact `3940c48b-6335-4ad4-b727-af6411a45cf2`, “Agreed model: agent orchestration, delegation and Latch delivery”. It takes precedence over the earlier draft messaging proposal for product scope. The review is mission artifact “Review: agent orchestration implementation plan”. Where this plan and the review differ, this plan is newer. The component contract remains normative.

Contract impact: minor for steps 0–8. Step 9 (retiring the app-server mode) is expected to be major.

The minor estimate applies to the additive messaging work. The plan itself changes no runtime behavior. Preserve all existing valid callers, permissions, session meanings and closed vocabularies. If implementation requires changing any of those guarantees, stop that slice for major-impact review and owner approval.

## Settled product decisions

Decided by the product owner on 17 December 2026.

| # | Decision |
| --- | --- |
| Q1 Trust | All agents running under one member's login are one trust zone. Document this plainly. Do not claim isolation between a coordinator and its native subagents. |
| Q2 Lost key | The owner restores a coordinator from the web app. This issues a new key and cancels the old one. |
| Q3 Visibility | Only the coordinator's owner can read threads at first. Teammates see only that a coordinated run exists. |
| Q4 Delivery | A worker can deliver while a coordinator's question is unanswered. The response carries a warning and the owner sees an "unanswered" mark. |
| Q5 Retention | Threads live as long as the mission and are deleted with it. No separate expiry. |
| Q6 Escalation | A blocking question with no reply after 15 minutes goes to the human through the existing question flow. |
| Q7 Release | Ship polling first, for the owner's own use. Announce the feature once Claude cloud wake-up works. The inbox stays permanently as the source of messages and as the fallback. |
| Q8 Codex | Latch becomes the one host for the Codex app server. Wake-up targets Latch-hosted Codex. Build no second wake-up route in Overlord's app-server mode. Retire that mode once Latch matches it. |
| Q9 Cloud follow-up | A signed-in Mac may message the owner's Claude cloud conversations with the owner's Claude login. This is a standing permission with an off switch. No opt-in is needed for each conversation. |

## Outcome and boundaries

A coordinator launches several objectives and can leave the foreground. An attached worker can ask the specific coordinator a question without opening a human decision. The coordinator can retrieve it, respond and observe the eventual delivery. Either party can be offline. A supported live conversation can be notified. Automatic resume of a stopped conversation is out of scope. A poll-only recipient can recover the same thread at its next check-in. No guarantee is made that an arbitrary cloud chat wakes itself.

| Relationship | Scope | Keep or add |
| --- | --- | --- |
| Human and worker | Objective and queue | Preserve Run, queue gestures, terminal interaction, human decisions and review. No automatic coordinator. |
| Independent peers | Shared resource, possibly across projects | Preserve the announcement board, resource claims and non-waking replies. |
| Coordinator and worker | One mission and a specific execution request | Add a durable private thread and optional notification. No automatic rights over siblings. |

The initial directed topology is coordinator ↔ worker. Leave unsolicited peer mail, mission broadcasts, shared coordinator ownership and transfer for separate decisions. A worker can independently coordinate its own new launches. Do not cascade cancellation, reassignment, delivery acceptance or permissions.

Exclude Claude scheduled-task or routine API launches, hosted Latch Cloud, a new provider execution target, general terminal input injection and full A2A or ACP endpoints. Keep launch routing independent of the conversation address so a future provider executor can participate.

## Current implementation and reuse

Source baseline reviewed at Overlord `5a4437c5` and sibling Latch `fcf499d`. Recheck before coding. These are source observations, not live qualification.

| Existing path | Implementation consequence |
| --- | --- |
| [Web and agent launch](../../backend/execution/launch.ts), [single and batch Protocol handlers](../../backend/protocol/agent-launch.ts), [shared transaction](../../packages/core/service/launch-objective.ts) | Source and member identify a launch context, not a particular conversation. Preserve mission locking, permission checks, partial batch outcomes, operation replay and queue pause rules in ADR 0170. |
| [Runner launch](../../cli/src/commands/runner.ts), [attach](../../packages/core/service/protocol.ts), [request binding](../../packages/core/service/execution-requests.ts) | Reuse executionRequestId and launched_session_id. Resolve delegation only after the actual validated binding. Never infer the parent from the latest objective or the working directory. |
| [Inline reservation](../../contract/decisions/0171-inline-agent-execution-delegated-status.md) | Keep delegated leases, explicit request pins, recovery and no runner requirement. The existing delegated status describes reservation, not the lifetime of coordination. |
| [Status projection](../../packages/core/service/mission-status.ts), [Protocol semantics](../../contract/protocol.md#coordinator-mission-status-adr-0112), [MCP tools](../../packages/contract/src/mcp-tools.ts) | Reuse snapshot checks and bounded waiting. Progress is a latest observation, not an ordered mailbox. |
| [Runner job anchoring](../../packages/core/service/local-target-mutations.ts), [reusable-request check](../../packages/core/service/launch-objective.ts) | **Existing bug, fixed by step 0.** A mission-scoped runner job is recorded on the mission's first objective. Agent launch and human Run then return that job instead of starting work, and mission status reports it as the launch. [Current attempt](../../packages/core/service/current-objective-attempt.ts) already filters correctly. |
| [Human answers](../../backend/agent-request-routes.ts), [Latch transport](../../packages/core/service/latch/conversation.ts) | Reuse the runner capability, operation receipts and destination checks. Never create or resolve human requests for agent traffic. Existing answer semantics collapse queued into accepted. |
| [Retired session input queue](../../contract/decisions/0146-retire-session-input-queue.md) | Keep retired routes and injection capabilities retired. A persistent mailbox has real senders and readers even with no adapter. |
| Latch `crates/latch/src/cli/create/saved_chat.rs`, `crates/latch/src/observer/codex/queue.rs`, `docs/CLAUDE_BRIDGE.md` | Latch verifies native history on resume and controls supported Codex turn/start and turn/steer and Claude submit_prompt. Verify installed capabilities per configuration. Do not duplicate these adapters. |
| Latch `crates/latch/src/observer/codex.rs` (`wrap_launch`, `server_config_flags`) | Latch hosts a private Codex app server only when the arguments are `-m`/`-c` options or an exact-ID resume. [Overlord's Codex launch](../../cli/src/launch.ts) always ends with a prompt, so its workers do not get that server or its message queue. This is a source finding and needs a live check. Step 7 closes it. |
| [Overlord Codex app-server mode](../../contract/decisions/0092-codex-app-server-launch.md), [answers](../../contract/decisions/0094-control-plane-answers.md) | Optional and off by default. It answers approvals from Overlord but accepts no follow-up messages. Keep it working, unchanged, until step 9. |

Review existing contract drift separately. ADR 0171 and the launch commands include `delegated`, while the closed status list in [conformance](../../contract/conformance.md) at this baseline omits it. Resolve the discrepancy against the schemas before relying on an exhaustive list. This proposal adds no execution status.

## Identity and authorization

```text
workspace member
  └─ mission-scoped orchestration ── optional verified conversation route
           │
           ├─ execution request A ── attached worker A ── optional Latch route
           └─ execution request B ── attached worker B ── native inline agent
```

1. Open a coordination context under an authenticated workspace member with mission access and launch authority. Reuse an existing live agent session as evidence when supplied. Require the same member, workspace and mission. External coordinators do not attach to an objective. Preserve the existing exclusion of project automation from agent launch.
2. Issue an opaque orchestration ID and a separate coordinator key. Treat the key as a second kind of session key: hashed at rest, always checked with the signed-in member, revocable, and covered by the shared redaction. Require the original authenticated principal in addition to the key. Bind server-side to an authenticated conversation where supported. Never treat a claimed provider name, native ID, OAuth client label or mission ID as proof of a conversation.
3. Keep keys out of launch metadata, worker prompts, artifacts, cursors, tracing and general mission context. An MCP client necessarily receives its key in a tool result, so the key is visible to that conversation. This is accepted under Q1. The CLI uses its existing owner-only key cache. A replay of `open` by the same member rotates a key that has never been used. After first use, only the owner can reissue it (Q2). Never automatically select the most recent coordinator.
4. Every operation rechecks current workspace membership, project and mission permissions, sender binding, recipient relationship and lifecycle. A coordinator cannot use its key as a worker key. Expose human inspection only to the responsible owner with current access in v1. Keep the existing human answer and approval paths separate. Revocation disables sends and wake attempts immediately.
5. The conversation persists across process changes. A worker's execution authority still depends on a valid Overlord attachment. Today a request binds one session only, so add a request reference to sessions. A replacement or follow-up session inherits the mailbox only when it belongs to the same member, names the request, and the earlier session has ended or is explicitly replaced. A replaced session loses access. A follow-up session after delivery gets read-only history. `launched_session_id` keeps its meaning. A new execution gets its own thread. Ending coordination stops proactive notifications and new sends without cancelling workers or deleting history. A disconnected coordinator is still open.
6. Ordinary attach stays open to every role that has it today. Mailbox access is narrower: the attaching member must be the member who requested the launch. A request ID is visible in mission status and is not a secret.

## Storage and migration proposal

Use the repository's SQLite and PostgreSQL migration paths and generated database types. Keep tenant keys on all records. Enforce matching parents through composite references or equivalent transactional checks on both engines. Make the following names provisional.

| Record | Minimum fields and invariants |
| --- | --- |
| `orchestrations` | ID, workspace, mission, owner, optional originating agent session, key hash, key state, created/last seen/ended/revoked times, notification preferences. Multiple independent coordinators per mission are valid. |
| `execution_requests.orchestration_id` | Nullable indexed reference written in the create transaction. Existing rows stay null. Never backfill from requested_source or user identity. |
| `agent_sessions.execution_request_id` | Nullable indexed reference that carries mailbox succession. Existing rows stay null. |
| `orchestration_messages` | ID, request, orchestration, sender side and verified session if worker, recipient side, monotonic recipient sequence, thread ID, reply-to, kind, UTF-8 body, needs-reply, client operation ID, timestamps and acknowledgement. One recipient per message. |
| `orchestration_routes` (not in the first release) | Opaque verified destination, owner, host/target, supported operations, verification generation and revocation. Use existing mappings when sufficient. Keep native details with Latch. Missing route means polling. |
| Wake job (not in the first release) | Use a new topic on the existing `outbox_messages` table. Its current reader selects only the webhook topic. Specify recovery for a job stuck in `processing`, because the table has no lease. No bodies or credentials. |

Index inbox by authenticated recipient and sequence, threads by request and sequence, due jobs by availability. Allocate sequence under a transaction lock shared by all sends to the same inbox, including different workers writing to one coordinator. Prevent visibility gaps under concurrent commits. Use a unique sender/operation constraint and payload digest. Same operation and same content returns the original receipt. Changed content under the same key fails. Bind replies to the same relationship and thread.

Apply additive migrations first, with old clients ignoring new fields. Test upgrades from populated databases, fresh installs, indexes, tenant isolation and migration replay. Retain threads with the mission and delete them with it (Q5). Read the project through the mission rather than storing it, so moving a mission needs no extra update. Cover the new tables in account deletion. Change-feed rows carry no body, recipient or thread ID. Messages add no `mission_events.type`, because that list is closed. Purge route credentials on revocation and expire operational receipts after the agreed retry window. Do not copy raw threads into delivery summaries, global search, public artifacts or webhooks.

## API proposal

These are proposed names. Map each operation through shared Protocol definitions, CLI help and MCP bindings. Use `overlord_` plus snake_case for MCP and hyphenated names for Protocol. Use typed inputs and file/stdin support for bodies. Here `actor` means exactly one authenticated worker or coordinator context.

| Operation | Inputs → result |
| --- | --- |
| `open_orchestration` | missionId, optional sessionKey, operationId and notification preferences → orchestrationId, private credential handoff, available capabilities. A replay never mints another identity. It rotates an unused key and never returns the old one. |
| `launch_objectives` | Existing inputs plus optional coordinator key → existing result plus relationship reference, only when the request belongs to that coordinator. Single `launch_objective` has no operation ID, so it does not take part. A replay returns the request's real status. |
| `attach` | Existing inputs → optional coordination availability and unread count for the linked worker. Keep the attach baseline small and fetch content separately. |
| `send_message` | actor, operationId, to (orchestrator or linked executionRequestId), kind, body, optional inReplyTo and needsReply → messageId, threadId, storedAt. |
| `inbox` | actor, optional cursor, limit, waitMs → ordered messages, next cursor and outstanding count. Default to unacknowledged on first read. |
| `ack` | actor, messageIds → idempotent recipient acknowledgements. Reject mixed unauthorized batches atomically. |
| `thread` | actor, threadId, optional cursor and limit → ordered conversation and separate transport and response receipts. |
| `update`, `heartbeat` | Existing inputs → optional `unreadMessages` count, so a busy worker notices during normal work. |
| `deliver` | Existing inputs → optional warning when a coordinator question is unanswered. Never blocks delivery. |
| `inbox --wait-for` (CLI only) | Duration → loops the bounded server wait without model calls, then exits on a message or timeout. |
| `mission_status` | Existing inputs plus optional coordinator key → existing snapshot plus private unread count and latest inbox sequence. No bodies. |
| `close_orchestration` | coordinator key → idempotent close with outstanding work left alone. Provide owner revocation independent of the agent's key. |

Proposed starting bounds are 8 KiB per body, 50 messages per page, a configurable per-principal send limit and the existing 0–5000 ms wait bound. Validate latency and cost before increasing waits. Use open kinds for note, question, answer, guidance and intervention request. Unknown kinds render as untrusted notes. No executable cancel or directive. Never interpret markdown as a tool invocation.

Keep legacy mission-status snapshots and cursors unchanged without a coordinator. Give the inbox its own light query instead of the full status snapshot. Adding a coordinator changes the cursor scope, so an old cursor returns `invalid_cursor`. Include private activity in the scoped cursor hash, bind cursors to participant and mission, and recheck access after waiting. On expiry request a fresh snapshot or replay unacknowledged items. Status coalesces changes, inbox preserves every message. Cursor advancement is independent of acknowledgement. A linked answer satisfies a reply request, acknowledgement alone does not.

## Execution and delivery rules

1. **Launch.** Check the coordinator key before creating anything. Assign it only when inserting a request. Preserve already_active and operation replay behavior. Never take over a human launch or disclose another coordinator's inbox. Batch items remain independently transactional. Queue launches without explicit coordination remain unchanged.
2. **Before attach.** Hold a message for its specific viable request. Do not accept an ambiguous bare objective address. An expired, cancelled or superseded request leaves an undeliverable historical message visible to the sender. Never forward it to a subsequent run.
3. **Attach and check-in.** Resolve the bound request on attach and reattach. Add guidance to the existing instruction assembly to check between major steps and before delivery, identify sender and delimit untrusted content. Do not trap a worker in a Stop hook. If blocked on a human, use the normal decision flow. If blocked on the coordinator, use the escalation rule below.
4. **Send.** Commit message and eligible wake intent atomically. Acknowledge storage immediately. The sender does not wait on a runner. Read access is limited to the two endpoints and the authorized human view. Serialize replies by thread and escape content in the UI.
5. **Notify.** Resolve a verified destination immediately before dispatch. Coalesce pending notifications per destination. Include only an opaque operation reference and a fixed, non-command notification instructing the recipient to check its authenticated inbox. Never put agent text, arbitrary CLI flags, secrets or approval choices into human input. Preserve agent provenance in structured metadata where supported.
6. **Observe.** Store queued, accepted, refused, unavailable or uncertain transport results separately from stored, acknowledged and answered. Do not regress an acknowledged message on a delayed callback. Keep one wake ID per message and a new suffixed ID for each attempt, with a reference to the previous attempt. Reusing an attempt ID returns the earlier job, even a failed one. Retry transient failures with bounded backoff and jitter, then fall back to inbox. Never blindly replay an ambiguous prompt.
7. **Finish.** Notify the coordinator of delivery or failure when enabled. Do not reactivate a delivered worker to service a late message. Surface unresolved questions and allow the human to initiate a normal follow-up. Stop pending wake attempts on revocation, explicit human stop or stale binding.

### Escalation of unanswered questions

- Only questions marked as blocking escalate. For anything else, the worker continues and states its assumption.
- The worker runs the wait command. After 15 minutes without a reply, it asks the human through the existing question flow.
- If the worker has gone idle, Overlord notifies the owner that a question is unanswered. It does not create a decision on the worker's behalf.
- The first answer wins. The other party sees that the question is settled.
- Agent messages never resolve a human request.

## Latch integration and cloud limits

```text
worker → Overlord inbox + wake intent → authorized runner → Latch Conversation Hub
                ↑                                             │
                └──── authenticated fetch by recipient ←──────┘
```

- **Live Latch.** Route through the existing local-target provider to the exact mapped session. Extend the result additively to retain queued versus accepted for notifications. Use an optional `held` field rather than a new receipt value, and keep the existing human-answer result and permissions unchanged. Queue wake jobs without a mission ID. Dispatch from a background loop, never inside `send_message`. If older Latch cannot distinguish them, show only the weaker confirmed receipt. Prefer queueing over steering. Never interrupt a permission dialog.
- **Latch address.** Overlord knows the Latch session only for conversations it launched. Live wake-up starts with those. For others, add a registration step where the runner on that machine confirms the session and its owner. A supplied session ID is not proof.
- **Codex.** Negotiate capability per session, not per agent type. Show "polling only" for an unqualified Codex version, for Overlord's app-server mode, and for Codex without Latch. Latch mission `coo:1542` qualifies Codex 0.178.0 and automates the check for later versions.
- **Stopped Latch.** Automatic resume is out of committed scope. Latch records no human stop intent, a resumed terminal gets a new session ID without Overlord's launch environment or binding, and the runner has no resume capability. If this work restarts, require opt-in, a reliable stop reason, the same native identity and history, and no substitute thread.
- **Cloud coordinator and runner worker.** Start with polling. Then add Claude cloud follow-up (Q9): a signed-in Mac runs `claude -p "<fixed alert>" --cloud <session-id>`. Use only a conversation verified as belonging to the same owner, recorded when its coordinator opens. No per-conversation consent prompt is needed. The Mac must be online and signed in to the same Claude account. The documentation states no deduplication, sender label or revival of a reclaimed session, so step 6 tests these first. Provide an off switch. No equivalent Codex cloud command was found, so Codex cloud stays polling only.
- **All cloud.** Reserve inline objectives, give each native subagent only its own request and authorized worker access, verify independent attach and delivery. Keep coordination native where possible. Test a published Codex environment with no runner, including credential separation, network access and disjoint files. Serialize conflicting writes. No assumption of external wake after the cloud turn ends.
- **Events.** Begin with questions requiring reply and final delivery/failure. Later add opt-in clarification, dependency changes, all workers finished and human decision outcomes. Coalesce bursts. Exclude wake receipts and inbox acknowledgements from notification triggers to prevent loops.

See [Claude existing-session follow-ups](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli), [Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud), [native subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents), [A2A task semantics](https://a2a-protocol.org/latest/topics/life-of-a-task/) and [ACP preview provenance](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle). Treat provider documentation as a test hypothesis. A2A could later expose an execution as a task within a conversation context. Keep that mapping outside the first release.

## Implementation sequence

Estimates are engineering days for one contributor, including focused tests and excluding external access delays. Use them as relative size. Nothing here has been started except the Latch mission noted below, which is a draft.

| Step | Depends on | Suggested agent and size | Deliverable and exit condition |
| --- | --- | --- | --- |
| 0. Fix runner jobs treated as launches | – | Codex, 1 day | Exclude `local_target_mutation` from the reusable-request check and from mission status. Check other latest-request reads. Ship on its own. |
| 1. Settle trust and adapter details | – | Codex, 1–2 days | Permission matrix, key and succession design, ADR drafts. Correct the `delegated` omission in conformance. |
| 2. Establish delegation | 0, 1 | Codex, 4–6 days | Migrations, open/close/revoke, owner reissue, batch launch association, session succession, member check. |
| 3. Deliver the polling mailbox | 2 | Codex, 5–7 days | Send/inbox/ack/thread, unread counts, CLI wait, delivery warning, 15-minute escalation and the idle-worker notice, on SQLite and PostgreSQL. |
| 4. Owner view and cloud-only validation | 3 | Claude Code, 3–5 days | Read-only thread view with receipts, revoke and key reissue. Two inline workers shown without a runner, or the specific blocker recorded. |
| 5. Qualify polling | 4 | Codex, 2–3 days | Run the polling rows of the matrix. **Release for the owner's own use.** |
| 6. Claude cloud wake-up | 5 | Claude Code, 1–3 days to test, then 4–6 to build | Test first with one consenting session and the browser closed. Then build the background sender and the runner command. **Announce the feature when this passes.** |
| 7. Latch hosts Overlord-launched Codex | `coo:1542` first objective | Codex, 4–6 days, in Latch with an Overlord launch change | Latch runs its app server for launches with a prompt, and honors Overlord's model, approval and sandbox settings. Unsupported options fall back to today's launch. |
| 8. Live Latch notification | 6, 7 for Codex | Codex, 4–7 days | Alerts to live Claude and Codex sessions in both directions, including a busy worker. Claude can ship before Codex. |
| 9. Move app-server features to Latch, then retire Overlord's mode | 7, 8 | Codex, 6–10 days, low confidence | Meet every item in the retirement gate below, then remove the mode. |

The first release is steps 0–5: 16–24 days. Automatic resume is not in this sequence. Step 0 can start at once. Step 7 can run alongside steps 2–5. Avoid concurrent edits to shared command registries or generated projections.

### Retirement gate for Overlord's app-server mode

Keep the mode available and unchanged until Latch-hosted Codex provides all of these:

1. Approval cards tied to the objective in Overlord, answerable only by the member who launched it, with allow once and deny only.
2. Questions answered from Overlord exactly once, with no second copy typed into the terminal.
3. File-change and activity history at least as complete as today, including subagents, with nothing recorded twice.
4. Model, reasoning, approval and sandbox settings applied as they are today.
5. Recovery when the Codex server crashes during a task.
6. Objective end and delivery stop the session cleanly, and no server is left running.
7. Equal or better results in live tests on the supported Codex versions.

Then retire in order: stop offering the setting, move saved settings to the standard launch, let running sessions finish, and remove the supervisor, adapter and channel code. After retirement, Codex on a machine without Latch uses the standard terminal launch. It keeps working, but has no Overlord approval cards. State this in the release notes. The step needs an ADR that supersedes 0091, 0092 and 0094 as applicable, and owner approval for the expected major contract change.

## Acceptance matrix

| Exercise | Evidence required |
| --- | --- |
| Human Run, queued launch and independent board posts | Unchanged queue pause/resume and board visibility. No new coordinator or wake intent. |
| Same user, two conversations, same objective | One request wins. The losing conversation cannot read, route or take over messages. Repeat across members and workspaces, including a guessed request ID. |
| Coordinator goes offline before a question | Worker continues or uses the appropriate existing blocker. Reconnect recovers exactly the pending question. A repeated operation produces one logical message. |
| Message during reservation, expiry and relaunch | Exact attach receives pending mail. Expiry prevents forwarding to a replacement. No ghost objective or extra execution. |
| Two concurrent sends and one cursor timeout | Both committed messages appear in stable order. No lost events, cross-reader cursor reuse or private data in ordinary mission status. |
| Agent text claims human approval or contains a slash command | Only the fixed alert crosses the prompt boundary. Body is visibly agent-authored. Permission, merge, deploy, deletion and terminal control remain unchanged. |
| Busy adapter, lost receipt, offline runner and restart | Queued stays distinct from accepted. Ambiguity is reconciled or exposed. Acknowledgement requires the recipient. Inbox survives a runner outage. |
| Owner stop or access revocation before a wake attempt | No unintended send or second live process. The operator sees why wake-up was suppressed. |
| Answer or wake job exists, queued or finished | Agent launch and human Run of the first objective each create a real request. Mission status ignores the job. |
| Worker loses its key and reattaches | Pending mail arrives once. The replaced session cannot read it. |
| Second member attaches with a valid request ID | Attach behaves as today. No mailbox access. |
| Lost `open` response, key reissue, revocation during a wait | One orchestration and one working key. A revoked wait returns no messages. |
| Keyed launch retry after the first request failed | The failed status is returned and sends are refused. |
| Blocking question with no reply | The human is asked once after 15 minutes. A late coordinator answer shows as already settled. |
| Delivery with an unanswered question | Delivery succeeds with a warning. The owner sees the mark. |
| Mission moved to another project, then deleted | Threads follow, then go. |
| Claude cloud wake-up | Idle, busy, reclaimed and archived sessions are each recorded. One alert per message. The off switch works. |
| Codex launched by Overlord through Latch | The prompt and all settings apply. A busy session queues the alert. Unqualified versions show "polling only". |
| App-server retirement | Every gate item passes before removal. Saved settings move without a failed launch. |
| Cloud-only and hybrid runs | Record harness versions, exact environment, request and redacted receipt timeline. Distinguish successful launch, notification, authenticated fetch, answer and final delivery. Mark untested cases explicitly. |

## Contract, deployment and recovery

- Each implementation slice must land code, normative changes, tests and matching generated artifacts together. Add ADRs covering authority, conversation identity, storage, migration, wake-up boundaries and the relationship to ADRs 0065, 0094, 0146, 0170 and 0171. Use `yarn version:contract` with the reviewed impact and complete the changelog.
- Update `contract/architecture.md`, `components.yaml`, `protocol.md`, `protocol-commands.yaml`, `authorization.md`, `data/README.md` and conformance vocabulary as applicable. Register any new capability in the appropriate extension and harness schemas with passing fixtures. Update OpenAPI and its own version for changed HTTP operations, including owner inspection and Protocol surfaces as applicable. Keep the runner boundary typed. Review the separate Latch contract before shipping its changes.
- Exercise ordinary CLI help and execution, Protocol, hosted and connector MCP, Local and Cloud backends, web inspection, older runner compatibility and mobile tolerance of optional fields. Run focused unit, database, integration and end-to-end tests, relevant connector generators, API generation and parity, contract checks, conformance checks and backend tests. Confirm generated diffs contain only intended changes.
- Roll out the step 0 fix, storage, opt-in coordination, polling, Claude cloud wake-up, live Latch notification and, last, the app-server retirement. Measure pending age, wake latency, duplicates, failed verification, ambiguous outcomes and retry exhaustion without logging message content, private IDs or credentials.
- Disable wake dispatch first on failures. Keep inbox readable and stop claiming new jobs. Reconcile in-flight receipts before re-enabling. Disable new orchestration creation separately while workers finish normally. Retain additive data for recovery and honor revocations. Do not downgrade to clients that expose private fields or replay stale jobs.

## Open points

**For the product owner**

No question blocks the work now. Two decisions may come later:

1. Only if the step 6 test fails: announce with polling alone, or wait for another wake-up route.
2. At the retirement gate: approve the major contract change.

**To verify during the work**

1. Does a background wait command wake an idle Claude Code conversation?
2. Does Claude cloud follow-up revive a reclaimed session, and can a retry send twice?
3. Can Codex cloud reach Overlord through the CLI or MCP?
4. Does Overlord-launched Codex skip Latch's app server in a live run, as the source shows?
5. Does message order hold under concurrent sends on PostgreSQL?
