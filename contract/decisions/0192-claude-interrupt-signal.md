# ADR 0192: Claude Interrupt as a session-interrupted signal

- Date: 2026-12-20
- Status: accepted
- Related: 0087, 0088, 0177, 0187, 0190, 0191
- Contract impact: minor

## Context

Claude Code 2.1.335 added an `Interrupt` hook event. Live on 2.1.353, Esc in the
terminal sends:

```json
{
  "session_id": "…",
  "prompt_id": "…",
  "permission_mode": "auto",
  "hook_event_name": "Interrupt",
  "source": "user",
  "reason": "stop",
  "via": "terminal"
}
```

and no `Stop` follows; the next prompt fires `UserPromptSubmit` and then `Stop`
with a new `prompt_id` (`connectors/adapters/claude/fixtures/interrupt-esc.json`).
Claude documents `source` as `user`, `session` or `system` and `reason` as
`stop`, `permission_denied`, `rewind` or `other`. A plugin `$.turn.abort`, and
every stop Latch makes, report `system`. Before this decision an interrupted
worker looked the same as a busy one: its coordinator was not told and
`mission-status` showed nothing.

`claude plugin validate` on 2.1.328 and 2.1.334 accepts a plugin that registers
`Interrupt` with the warning "unknown hook event; entry ignored at runtime" and
keeps the other hooks; 2.1.335 and later accept it cleanly.

## Decision

- The Claude plugin registers `Interrupt` as an `mcp_tool` hook
  (`overlord_hook_interrupt`, `onFailure: continue`, timeout 10 s). The tool
  forwards `hook_event_name`, `session_id`, `cwd`, `prompt_id`, `source`,
  `reason` and `via` to `ovld protocol hook-event --hook-type Interrupt` and
  always answers `{}`. It never blocks or changes the stop.
- `hook-event` accepts `Interrupt` for Claude only. It posts `--turn-index`
  (the native `prompt_id`) and `--interrupt-source`, `--interrupt-reason`,
  `--interrupt-via`. Only an attached session with a key is recorded.
- The backend stores one `alert` mission event (an existing closed-vocabulary
  type) for the open session located by its key, idempotent on mission, session
  and prompt id. Its payload is
  `{hookType: "Interrupt", interruption: {by, source, reason, via, promptId}}`.
  `by` is `person` for `source: user`, `session`, `system`, or `unknown`. Raw
  values are kept only as short tokens. Nothing is inferred.
- In the same transaction it stores one server-written `interruption` mailbox
  message (operation id `interrupt:<eventId>`) to the coordinator of the
  session's newest unsealed coordinated request. Its fixed body says the worker
  has not delivered and may continue. No wake is enqueued.
- An interrupt changes no objective, session or delivery state. While the alert
  is the session's latest event, `Stop` reports no delivery needed, and
  `mission-status` shows `worker.interruption {by, source, reason, via, at}`.
  Any later event (a follow-up, an update, a delivery) clears both.

## Consequences

- Esc in an attached coordinated Claude worker yields exactly one coordinator
  inbox notice and a visible status; a duplicated hook adds nothing.
- Requester identity beyond the raw hook is not available here. Latch keeps the
  real requester (`terminal`, `phone`, `overlord`, …) in its Hub state
  `turnInterruption`, which this hook cannot read, so a Latch-hosted stop is
  recorded as `system`. Overlord has no path today that stops a Latch-hosted
  turn, so there is no `cancel_turn` call to mark with `requester: overlord`.
  Reading Latch's `turnInterruption` is a follow-up.
- Older Claude versions ignore the registration; no `versionRange` change.
- Claude can start a new turn on its own after an interrupt (a foreground Bash
  moved to the background). The notice and the status never claim the worker
  is idle for good.
