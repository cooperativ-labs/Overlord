# Polling release qualification

Plan steps 4 (second part) and 5 of [agent orchestration](agent-orchestration.md), objective
coo:1539.5byh, 17 December 2026. Contract impact: minor (189.4.0 → 189.5.0, the off switch in
[ADR 0179](../../contract/decisions/0179-coordination-off-switch.md)).

## Verdict

**Ready for the owner's own use (settled decision Q7), once this branch is deployed.** Every
polling row of the acceptance matrix passed, either live or in the conformance suite on SQLite
and PostgreSQL. The hybrid and all-cloud cases passed against a local backend built from this
branch. One limit remains: the Mac-to-container hybrid variant (a worker on the owner's Mac)
was not run, because it needs a deployed staging backend. Nothing was deployed or announced.

Two things the owner should know before using it:

- A worker blocked on the coordinator should escalate after 15 minutes. MCP-only workers have no
  `ask` tool, so they ask in their own conversation (ADR 0177).
- An unrelated defect was found: moving a mission that has a queued objective fails on
  PostgreSQL (below). It does not involve coordination.

## Environment

- Linux cloud container, Node 24.24.0, PostgreSQL 16.15, branch `claude/upbeat-lamport-vrgrf6`
  at `5afa8ec` plus this objective's change.
- Local backend: the real Express app (REST, Protocol, hosted MCP at `/mcp`) on
  `127.0.0.1:4391`, database `overlord_live_5byh`, migrated by `migratePostgres`. Two members
  of one workspace, an owner API token, a second-member token and an owner browser session were
  seeded with the conformance helpers (`backend/test-helpers.ts`). The harness lives in the
  objective's scratch directory and is not committed.
- CLI: `cli/bin/ovld.mjs` built from this branch (`yarn cli:build:prod`), pointed at the local
  backend with `OVERLORD_BACKEND_URL` and `OVERLORD_USER_TOKEN`. Each conversation ran as a
  separate process with its own `OVERLORD_HOME` and `HOME`.
- Hosted MCP: real JSON-RPC over HTTP to `/mcp` with a bearer token. Connector MCP: the stdio
  server `connectors/core/scripts/overlord-mcp.mjs` with `OVLD_BIN` pointing at the CLI.
- No execution target or runner was registered (`list-execution-targets` returned `targets: []`,
  `execution_targets` had 0 rows).
- Message bodies are not reproduced here. No body text appeared in server logs or in any table
  other than `orchestration_messages` (pg_dump search of the live database, 6 test phrases, 0
  matches after the test missions were deleted).

## Acceptance matrix, polling rows

Conformance means `backend/orchestrations.postgres-conformance.test.ts` and
`backend/agent-launch.test.ts`, run on SQLite and PostgreSQL.

| Row                                                                   | Result                 | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Human Run, queued launch and independent board posts                  | Pass                   | Live: a queue was created (`paused: true`) and an objective queued (`waiting`), no orchestration row and no `outbox_messages` row was created. Human Run on the live project answered 409 `primary_resource_not_connected` as before, because the test project has no linked resource. The board needs a linked resource, so the live project has none (`announcement_resource_not_found`). Covered by the unchanged backend suites for Run, queues and the board (see test numbers). |
| Same user, two conversations, same objective                          | Pass                   | Conformance: two coordinators race one objective, one wins, the loser gets `already_active` with no `coordination`. A second member with the request ID gets ordinary attach and no mailbox (`coordination` absent). Live: worker A reading or sending to worker B's request ID got 404 `not_found` (CLI exit 1), and worker B over MCP got `not found` for A's thread.                                                                                                               |
| Coordinator goes offline before a question                            | Pass                   | Live hybrid: the worker asked while no coordinator process ran. A repeated send with operation `hyb-q1` returned the same `messageId` `76a54eb7…`. A new coordinator process recovered exactly that one pending question (`outstandingCount 1`).                                                                                                                                                                                                                                      |
| Message during reservation, expiry and relaunch                       | Pass                   | Conformance: mail held for a delegated request, `request_expired` after expiry, held mail marked `undeliverableAt`, relaunch gets a new request and an empty inbox.                                                                                                                                                                                                                                                                                                                   |
| Two concurrent sends and one cursor timeout                           | Pass                   | Conformance: 13 concurrent sends from two workers read back one per page in stable sequence order; another reader's cursor gives `invalid_cursor`; ordinary mission status carries no `coordination`. Live all-cloud: two workers' questions arrived as sequences 1 and 2.                                                                                                                                                                                                            |
| Agent text claims approval or contains a slash command                | Pass                   | Conformance: bodies containing `/approve` and HTML come back only as escaped data; private status never contains body text. Attach adds only fixed guidance. No path converts a message into a decision or command.                                                                                                                                                                                                                                                                   |
| Busy adapter, lost receipt, offline runner and restart (polling part) | Pass                   | Live: no runner existed and the inbox worked throughout. The backend restarted twice with messages intact. Acknowledgement is recipient-only (conformance: a mixed batch gives `not_found` with no writes). Wake transport is not in this release, so `transport` stays `[]`.                                                                                                                                                                                                         |
| Owner stop or access revocation before a wake attempt                 | Pass (polling part)    | Live: owner revoke returned 200 and state `revoked`; conformance: a revoked wait returns no messages. No wake path exists to suppress.                                                                                                                                                                                                                                                                                                                                                |
| Answer or wake job exists, queued or finished                         | Pass                   | Step 0 (ADR 0172) tests in the backend suite; no wake jobs exist in this release.                                                                                                                                                                                                                                                                                                                                                                                                     |
| Worker loses its key and reattaches                                   | Pass                   | Conformance: successor attach with `mailboxSuccessor`; the displaced session gets `mailbox_replaced`; pending mail arrives once under the same IDs.                                                                                                                                                                                                                                                                                                                                   |
| Second member attaches with a valid request ID                        | Pass                   | Conformance (see row 2); live: the second member's owner-view read returned `{"coordinated":true,"orchestrations":[]}`.                                                                                                                                                                                                                                                                                                                                                               |
| Lost `open` response, key reissue, revocation during a wait           | Pass                   | Conformance: concurrent identical opens give one orchestration, generation 2, and only the latest key works. Live: owner reissue `POST …/reissue {"generation":1}` → 200, generation 2; the old cached key gave `invalid_key` (exit 1); the new key read the inbox.                                                                                                                                                                                                                   |
| Keyed launch retry after the first request failed                     | Pass                   | SQLite backend test: a runner request set to `failed` replays as `failed` with `coordination.requestStatus: failed`. Live (inline, PostgreSQL): request `2da8dbf1…` set to `failed`; the keyed retry was rejected `delegation_expired`, message naming `(failed)`, no new request (ADR 0171 behavior for inline); a send to it gave 409 `request_dead`.                                                                                                                               |
| Blocking question with no reply                                       | Pass                   | Conformance: escalation before 900 s gives `escalation_not_due`; after it creates one human request; a retry returns the same event; a later coordinator answer gets `already_settled`; the idle owner notice is sent once. Live: a second coordinator answer gave `already_settled`. Not run live for 15 real minutes.                                                                                                                                                               |
| Delivery with an unanswered question                                  | Pass                   | Live hybrid: delivery `3a97826f-e95e-4434-84c4-f9e8cfbc3e54` returned `coordinationWarning {code: unanswered, count: 1}`; the owner view marked that question `unanswered: true`.                                                                                                                                                                                                                                                                                                     |
| Mission moved to another project, then deleted                        | Pass                   | Live: mission `1ae30eda…` with a held message moved (PATCH 200); its thread and owner view were still readable; DELETE 200 left 0 orchestrations, 0 messages. Same deletion check for mission `357e0e9d…` (4 orchestrations, 8 messages → 0, 0).                                                                                                                                                                                                                                      |
| Cloud-only and hybrid runs                                            | Pass, with one blocker | See the two live cases below. Blocker: the Mac-to-container hybrid variant.                                                                                                                                                                                                                                                                                                                                                                                                           |

Not polling, so not run: Claude cloud wake-up (step 6), Codex launched through Latch (step 7),
app-server retirement (step 9).

## Live hybrid case

Coordinator and worker as separate CLI processes (`coord`, `worker`, then `coord2`), one member.

| Step               | Command and result                                                                                                                                                                                                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open               | `open-orchestration --operation-id hybrid-open-1` → exit 0, orchestration `fefbad6e-e0c5-4c99-a1ab-ce6c47c235cf`, generation 1, key cached and not printed.                                                                                                                                                           |
| Launch             | `launch-objectives --orchestration-id … executor inline` → exit 0, request `26ad93a6-8c92-4fed-88ae-a93028d8d6ba`, `delegated`.                                                                                                                                                                                       |
| Attach             | worker `attach --execution-request-id 26ad93a6…` → exit 0, session `a4b57ce2…`, `coordination.mode: active`, `unreadMessages: 0`.                                                                                                                                                                                     |
| Question           | worker `send-message --kind question --blocking true --body-file` twice → exit 0 both, same `messageId 76a54eb7…`.                                                                                                                                                                                                    |
| Closed coordinator | No coordinator process ran while the question was stored. A new coordinator conversation found the cached key stale after the owner reissued it (`invalid_key`, exit 1).                                                                                                                                              |
| Recovery           | Owner reissue (browser session) → 200, generation 2. New key: inbox exit 0, exactly the one question.                                                                                                                                                                                                                 |
| Answer             | `send-message --kind answer --in-reply-to 76a54eb7…` → `b88b7bef…`. Worker `inbox --wait-for 10` → exit 0 with the answer; `ack` exit 0; `inbox --wait-for 3` → exit 2 (timeout, nothing outstanding). A second answer → `already_settled`, exit 1.                                                                   |
| Delivery           | Coordinator question `3788b380…` left unanswered; worker `deliver` → exit 0, delivery `3a97826f…`, `coordinationWarning {unanswered, 1}`. The ended worker key then got `invalid_key`.                                                                                                                                |
| Close              | `close-orchestration` → `closedAt 15:17:42.206Z`; repeated → same time. New send → `orchestration_closed`, exit 1. `thread` after close → exit 0, 3 messages (question answered, answer acknowledged, unanswered question marked undeliverable). Owner view: 200, `Cache-Control: private, no-store`, state `closed`. |

Blocker: **a worker on the owner's Mac against this backend.** The backend ran inside this
container and is not reachable from the Mac. That variant needs a deployed staging backend. The
hybrid logic itself is transport-independent (CLI over HTTP in both cases).

## Live all-cloud case

Two inline workers, no runner. Coordinator `29a8deae-161b-41eb-8866-5cee7e4d1587`.

| Step        | Through               | Result                                                                                                                                                                                               |
| ----------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Launch      | CLI                   | One batch, requests `9eed5fe1…` (A) and `794327e9…` (B), both `delegated`, `executionTargetId: null`.                                                                                                |
| Worker A    | CLI                   | Attach exit 0 (`b51a3c1b…`), question `5284a9c0…`, cross-reads of B → `not_found`.                                                                                                                   |
| Worker B    | Hosted MCP            | `overlord_attach_session` with `executionRequestId` → session `7334baaf…`, mode active. `overlord_send_message` question `93d2e9ae…`; replay returned the same ID; reading A's thread → `not found`. |
| Coordinator | CLI                   | `inbox` → sequences 1 (A) and 2 (B), outstanding 2. Answer to A, ack.                                                                                                                                |
| Coordinator | Hosted MCP            | After owner reissue (key moved to the MCP conversation): `overlord_inbox` → only B's question outstanding; answer `fc4a0bc2…`; `overlord_ack`.                                                       |
| Coordinator | Connector MCP (stdio) | `overlord_thread` for A → sequences 1 and 3.                                                                                                                                                         |
| Delivery    | CLI and MCP           | A: `deliver` → `48890e16-cfe0-40a7-bc8c-7432a6436d93`, no warning. B: `overlord_deliver_session` → `37291bad-c65b-47ca-8abe-6fe328b74f8d`, no warning.                                               |
| Close       | Hosted MCP            | `overlord_close_orchestration` → `closedAt 15:19:08.057Z`.                                                                                                                                           |

All three requests ended `launched`, `requested_source agent`, no execution target. Untested: a
real Claude Code or Codex cloud session as the agent process; the processes here were CLI and
MCP clients driven by a script, which exercise the same server paths.

## Human Run, queues and the board

The off switch and the qualification change touch only open, coordinated launch and send. The
backend suite covering Run, queues, ADR 0170 queue pauses and the board passed (numbers below).
Live: queue create and queue-objective behaved as before, no coordinator or outbox row appeared.
The live project had no linked resource, so live human Run and board posts were refused for that
reason, exactly as before.

## Off switch

`OVERLORD_COORDINATION_DISABLED=true` (or `1`), ADR 0179. Tested live with the backend restarted
with the variable set, and in a new conformance test on SQLite and PostgreSQL.

| Operation while off                                       | Result                                                  |
| --------------------------------------------------------- | ------------------------------------------------------- |
| `open-orchestration` (CLI and hosted MCP)                 | 503 `coordination_disabled`, exit 1 / `isError`         |
| `launch-objectives` with a coordinator key                | 503 `coordination_disabled`, 0 requests created         |
| New `send-message` by worker (CLI and MCP) or coordinator | 503 `coordination_disabled`                             |
| Identical replay of a stored send                         | Original receipt (`3fb371fd…`)                          |
| `inbox`, `thread`, `ack`, coordinator `mission-status`    | Exit 0                                                  |
| Worker `heartbeat`, `deliver`                             | Exit 0, delivery `b935d545-5fdd-4913-b30e-1892978c0596` |
| `launch-objectives` without a key                         | `launched`                                              |
| `close-orchestration`, owner view, owner revoke           | 200 / exit 0; threads stayed readable after revoke      |

## Defects

- **Fixed here:** none needed a code fix besides adding the off switch.
- **Separate work:** moving a mission whose objective is in a run queue answers 500 on
  PostgreSQL: `run_queue_entries_project_id_mission_id_fkey` is violated in
  `moveMissionProjectTx` (`backend/repository.ts`). Reproduced on a mission with no
  coordination. Not covered by `backend/mission-project-move.test.ts`.
- **Observation, not a defect:** the CLI coordinator key cache lives under the OS user's
  global data directory (`~/.ovld/protocol-coordinator-keys`), not `OVERLORD_HOME`, so two
  conversations under one OS account share cached keys. This matches Q1 (one login is one trust
  zone).

## Test numbers

No new failures were introduced.

| Suite | Result |
| --- | --- |
| `yarn test:conformance` (PostgreSQL 16), before the new test | 406 tests: 403 pass, 3 skipped, 0 fail (matches the bcfy baseline) |
| `yarn test:conformance`, final | 408 tests: 402 pass, 3 skipped, 3 fail. The 3 failures were `terminating connection due to administrator command` in two database migration suites this change does not touch; rerun alone, all 5 tests of those files pass. So 405 pass, 3 skipped. |
| `backend/orchestrations.postgres-conformance.test.ts` (SQLite and PostgreSQL) | 10 of 10 pass, including the new off-switch test |
| `yarn test:backend` (SQLite) | 1156 tests: 1136 pass, 20 skipped, 0 fail |
| `yarn test:core` | 868 tests: 866 pass, 2 fail, both pre-existing: the attach budget fixture (`protocol.attach-context.test.ts`, response 12148 > 12000, fails identically at `6de63b4`, before this mission's mailbox work) and `repository-reads.test.ts` expecting git default branch `main` where this container uses `master` |
| `yarn contract:test` | 161 of 161 pass |
| `yarn contract:check`, `yarn check:conformance-versions` | Pass for 189.5.0 |
| `backend/protocol-subcommand-table.test.ts` | 6 of 6 pass (no new subcommand) |
| `yarn typecheck:core`, `yarn typecheck:backend` | Pass |
