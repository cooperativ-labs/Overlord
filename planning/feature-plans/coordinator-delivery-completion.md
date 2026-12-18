# Coordinator delivery completion: live checks, 2026-12-18

Contract impact: minor (189.14.0, [ADR 0187](../../contract/decisions/0187-coordinator-delivery-completions.md)).

Setup: a local backend from this checkout on SQLite, the CLI built from this checkout, each
agent in its own process and home. Latch ran in an isolated home with its own gateway, and
`ovld runner start` sent the alerts. One Mac, loopback network.

| Coordinator | Observed handoff |
| --- | --- |
| Service-level `inbox` with `waitMs` (conformance test) | 101 ms after acceptance on SQLite, 83 ms on PostgreSQL |
| `ovld protocol inbox --wait-for`, three runs | Exited 0.05 s, 0.04 s and 0.28 s after the message was stored |
| Offline, delivery sent twice | One completion on the next `inbox` |
| Idle headless Claude Code 2.1.352, background `--wait-for` | New turn started 1.07 s after `deliver` returned; correct delivery ID at 1.75 s |
| Idle Claude in Latch, `completion` alerts on, two deliveries each sent twice | Alert in the conversation after 9.7 s and 6.7 s; Claude had read the inbox and replied at 13.1 s and 10.4 s. One alert and one completion each |

The Latch time includes the five-second window that combines alerts and the backend's and
runner's polling intervals.

Not run live for completions: a Claude cloud conversation (it needs a deployed backend and the
owner's cloud conversation), Codex in Latch, a busy Latch session and a hosted backend over the
internet. Completion alerts use the same send path as question alerts, whose earlier checks are in
[latch-mailbox-qualification.md](latch-mailbox-qualification.md).
