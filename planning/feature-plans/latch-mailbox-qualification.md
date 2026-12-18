# Live Latch mailbox checks, 2026-12-17

Contract impact: minor. ADR 0181 adds optional alert details to owner inspection
and extends the existing private runner operation. No new migration is needed.

## One Mac

Tested with the Latch debug build from the prompted Codex work, an isolated
Latch home and loopback gateway, Claude Code 2.1.351 and Codex 0.178.0.
The clients received instructions to acknowledge a test alert without tools.
The runner sent only the fixed inbox reminder. Both conversations recorded
the alert and response markers. The second send followed the first during
the active turn.

| Runner observation | Claude | Codex |
| --- | --- | --- |
| Idle | accepted | accepted |
| Busy | accepted, held | accepted, held |
| Manual registration with native observer | matched | matched |
| Stopped | refused | refused |
| Gateway offline | unavailable | unavailable |

The first Claude test launch with an empty tools argument exited. A new
interactive launch succeeded. A stopped Codex terminal still appeared idle
briefly on the Hub. The runner now checks the terminal through Latch inspect
before opening the conversation socket. No stopped session was resumed.

## Scope of verification

The live runner test invoked the queued mutation executor with test
authorization. SQLite and PostgreSQL 18 conformance tests separately exercised
the backend in both directions, including old runner exclusion, mission-less
jobs, manual route selection, held and polling receipts, mailbox generation
change and revocation after claim. The loopback WebSocket fixture covered
pending questions, approvals (including an approval appearing during final
authorization), unqualified queue support and terminal loss. Live permission
dialogs, two Macs and a deployed end-to-end runner were not tested.

For an existing conversation, attach from the CLI inside the hosted session
with the matching native identity. Registration requires the same user's
observer evidence and the runner on the attaching device. If registration or
queue qualification is unavailable, use the inbox. The owner receipt reports
the provider response at send time. It does not track later queue drainage.
