# Claude cloud follow-up: test evidence

Plan step 6 (test) of [agent orchestration](agent-orchestration.md). Tested 2026-12-17 on macOS with
Claude Code **2.1.351**, a claude.ai sign-in (Max plan) and one disposable cloud conversation.
Contract impact: none (nothing built).

## Verdict

**Overlord can rely on this route as a best-effort notification, not as delivery.** The inbox stays
the source of messages and the fallback. Reclaimed conversations are untested, so do not promise that
a long-idle conversation wakes.

## Command

`claude -p "<message>" --cloud <session-id> --output-format json`
([documentation](https://code.claude.com/docs/en/claude-code-on-the-web#send-follow-ups-from-the-cli)).

- It queues the message and exits without waiting for a reply. It took 1–2 seconds here.
- Success: exit 0 and `{"ok":true,"session_id":…,"url":…}`. It means queued, not read or answered.
- Failure: exit 1, `Error: …` on stderr and usually `{"ok":false,"session_id":…,"error":…}` on
  stdout. Some failures print no JSON.
- `--output-format stream-json` is rejected and nothing is sent.
- Parse stdout only. A successful send can still write warnings to stderr, such as an expiring sign-in.
- The documentation states no minimum version for sending to an existing conversation.

## States

| State | Command result | Same conversation and history | Delay | How the model sees it |
| --- | --- | --- | --- | --- |
| Idle, web browsers not running | Exit 0, `ok: true` (text and JSON output) | Yes. A later message could quote the first test message exactly. | Reply within the same minute | An ordinary user message. No sender label. |
| Busy | Exit 0, `ok: true` | Yes | Handled after the running turn ended. Two queued messages were answered in one following turn. | Ordinary user messages, in send order |
| Reclaimed after long idle | **Untested.** Reclaim could not be produced or forced. | Untested | Untested | Untested |
| Archived by the owner | Exit 1, `ok: false`: `cloud session … is archived and cannot accept new messages` (text and JSON output) | Nothing was added. Earlier history was still readable. | Refused at once | It never reaches the model |

"Browsers not running" means no Chrome, Safari, Firefox, Edge, Brave or Arc process. The Claude
desktop app was running, so "nothing at all is viewing the conversation" was not established.

The documentation says a reclaimed conversation gets a fresh VM, with history restored, when it is
**reopened from claude.ai/code**. It says nothing about a CLI send to a reclaimed conversation.

## Retry after a lost response

- The same sentence sent twice arrived **twice**. There is no deduplication and no documented
  idempotency key or message ID.
- A client killed 0.6 s after start delivered nothing. A client killed at 1.1 s had **already
  delivered**, although it reported nothing. These timings are single samples, not thresholds.
- The send command returns no message ID, and the CLI has no command that reads a cloud
  conversation. No supported way was found for the runner to detect a duplicate. (Tools inside a
  Claude Code session can read the owner's conversations; a background sender cannot use them.)

So the outcome of a lost or timed-out send is **unknown**. Record it as `uncertain` and do not replay
it blindly. Make the alert harmless to repeat: fixed text that only asks the coordinator to check its
inbox, carrying the wake ID so that the model can recognise a repeat. No message body.

## Account ownership

- No documented or CLI command says which account owns a conversation, or lists cloud conversations
  without a terminal picker (`claude --teleport`).
- `claude auth status --json` reports the Mac's signed-in account (`email`, `orgId`,
  `loggedIn`, `loginExpiresAt`). It says nothing about a conversation.
- There is no read-only probe. The only check available is the send itself, which delivers a message.
- Whether a send to **another account's** conversation is refused was not tested (no second account),
  and whether an organisation member can send to a shared conversation is unknown.

This conflicts with the plan's "use only a conversation verified as belonging to the same owner".
Smallest safe correction for the build: accept a conversation ID only from the coordinator session
that opens under the owner's own credential, store it with the Mac account it is first sent from,
stop sending when that account changes, and treat a refused send as unavailable. This is a binding
rule, not proof of ownership; the build objective should record that in its ADR.

## Which failures can be told apart

| Case | How produced | Observed error | Distinguishable |
| --- | --- | --- | --- |
| Signed out | Empty `CLAUDE_CONFIG_DIR` | `Cloud sessions need a claude.ai sign-in…` (JSON) | Yes |
| Rejected credential | Invalid `CLAUDE_CODE_OAUTH_TOKEN` | `Cloud sessions aren't available: api.anthropic.com didn't accept this session's credentials…` (stderr only, no JSON) | Yes, by text |
| Offline | Proxy pointed at a closed port | `connect ECONNREFUSED …` (JSON) | Yes for this simulation; other network failures will have other text |
| Not found | Made-up, well-formed ID | `Session not found: …` (JSON) | Yes |
| Malformed ID | `session_nope` | `invalid session ID…` (JSON) | Yes |
| Wrong account | **Untested** | Not documented. It may read as not found. | Unknown |
| Archived | Owner archived the test conversation | `cloud session … is archived and cannot accept new messages` (JSON) | Yes |

All use exit code 1, so classification depends on English error text that can change between
versions. Treat an unrecognised error, a timeout or a killed process as `uncertain`, not as `refused`.

None of the failed sends above reached the test conversation.

## Limits for the build

- Queued is the strongest receipt. An answer or an inbox acknowledgement is the only proof it was read.
- One send per wake attempt; never retry an `uncertain` one automatically.
- The Mac must be online and signed in to the conversation's account. Sign-ins expire.
- The model cannot tell the alert from a message the owner typed, so the fixed text must name Overlord
  and ask for nothing beyond checking the inbox.
- Before announcing the feature (Q7), test a reclaimed conversation: send to one left idle for a day
  or more and record whether it runs.
