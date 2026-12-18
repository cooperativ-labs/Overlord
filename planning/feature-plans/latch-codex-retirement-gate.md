# Codex retirement gate, 2026-12-17

**Hold retirement.** Contract impact: minor. ADR 0182 adds an opt-in Latch host
to the existing app-server path. It still needs Overlord's channel client,
thread tracker and supervisor. Keep ADRs 0091, 0092 and 0094 in force.

## What was exercised

Latch main cdc710c, Overlord based on e5d40ae6, macOS arm64, Node 26.
With the new Latch first on PATH, select app-server mode and set
`OVERLORD_CODEX_HOST=latch` in the launching environment. The default still
starts Codex directly. The prompted Latch TUI owns its first turn and its Hub
queue. Attaching another turn starter would risk two submissions. Consequently
this qualification uses the headless Latch host and the existing remote TUI
attach path. It does not upgrade ordinary prompted sessions or advertise
mailbox wake support on this channel.

Run from the Overlord root after building Latch and the CLI. Use short paths
for Darwin sockets. The executable arguments must be the actual binaries.
The test grants one command in a disposable directory and kills only the
verified test server during a stalled model response.

```sh
mkdir -p .overlord/tmp/gejn
PATH="$PWD/../Latch/target/debug:$PATH" TMPDIR="$PWD/.overlord/tmp/gejn" \
  node --import tsx scripts/qualify-latch-codex.mts /absolute/path/to/codex
```

The test uses the branch's HTTP routers, a fresh SQLite database, real Codex
and Latch processes, and deterministic Responses API frames on loopback.
It directly mints a launch channel and invokes the built sidecar. It does
not use a production account, deployed backend, or external model.

| Gate | 0.177.3 | 0.178.0 | Evidence and remaining checks |
| --- | --- | --- | --- |
| 1. Objective approval | Pass | Pass | One control_plane permission on the test objective. The owner submitted allow once over HTTP and the command wrote proof.txt. The backend suite checks denial, wrong member, invalid standing grants and closed channels. Concurrent TUI answers are covered by replay. Live patch approval remains untested. |
| 2. One question answer | Pass | Pass | One choice card, HTTP 200, exactly one output for call_2 with Blue before the crash. No terminal writer or redelivery path. An attached interactive TUI was not present. |
| 3. Complete history including children | Untested | Untested | Eight events posted per final run. Earlier completed-turn recovery imported two items with two duplicates recognized per version. Replay verifies root and child edits once, nested lineage and inherited fork filtering. Live child edits and the objective change ledger were not verified together. |
| 4. Settings | Untested | Untested | Both accepted gpt-5.4, low effort, read-only and on-request with user review. The command required approval. Flag translation passed in CLI tests. Effective reasoning and the full settings matrix were not measured live. |
| 5. Server crash | Pass | Pass | After the choice, the fixture held the next response open. Killing the private server produced one restart, a continuation request and successful objective shutdown. |
| 6. End, delivery and orphans | Untested | Untested | Objective completion passed on both. Session state and socket directories cleared and the replacement process group no longer existed. Delivered-idle expiry, watchdog and orphan reaping have automated coverage. A live 15-minute delivery expiry and hard supervisor death remain unchecked. |
| 7. Overall live parity | Fail | Fail | Missing live coverage above and no single prompted Latch session combining these cards with the qualified Hub queue. No side-by-side interactive comparison. |

The initial Darwin relay timed out because the accepted socket inherited
nonblocking mode. The blocking-copy regression test now passes. The live
backend also detected null optional event metadata. The transport omits
absent fields and the final runs had no validation warnings.

## Supporting evidence

- 13 Latch Codex observer tests and 66 Overlord CLI app-server tests passed.
- 17 backend tests passed across the control-plane answer suite (SQLite)
  and answer delivery, session sweep and conversation conformance suites
  (SQLite and PostgreSQL 18). The live fixture used SQLite only.
- 20 current OverlordMobile tests passed on an isolated iOS 27.3 simulator
  (source based on db9d2a5). AgentRequestAnswerTests verified the permission
  card, launcher restriction and read-only state. AgentRequestReplySubmissionTests
  covered single submission and a lost race. The HTTP fixture used the mobile
  optionId form. A mobile client has yet to resolve a live Latch card end to end.
  Keep delivery.mode limited to the supported control_plane value here.
- Contract check, 161 contract tests and conformance version checks passed.
  No migrations or deployment.
