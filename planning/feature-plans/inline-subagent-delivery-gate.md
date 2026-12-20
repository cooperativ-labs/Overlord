# One-time delivery reminder for inline Claude workers (SubagentStop gate)

Objective coo:1566.ey4s, 20 December 2026. Prototype below.

**Shipped in coo:1574.v5sp (ADR 0193, contract 189.19.0, connectors 0.3.129).** As an `mcp_tool`
SubagentStop hook, which a live 2.1.353 probe showed fires with `agent_id` and honours a block.
Open question 1 is answered: a subagent's Bash environment has no agent identifier, so binding
happens at PostToolUse in CLI hook state, from the MCP attach response or from a receipt that
`attach --execution-request-id` writes. Open question 2: the reminder names the request and the
objective. Live runs of the shipped hooks: `scripts/probes/claude-subagent-delivery-gate/shipped/`.

**Contract impact (this objective): none.** The prototype lives in
`scripts/probes/claude-subagent-delivery-gate/`. Adopting it would be **minor**, with an amendment to
ADR 0088 (and a note on ADR 0171), as described below.

## Problem

An orchestrator that runs an objective inline (ADR 0171) usually hands it to a Claude subagent. The
subagent attaches with `--execution-request-id` and works in the parent's session. If it ends
without delivering, nothing notices: the parent's Stop reminder is about the parent's own objective,
`SubagentStop` is unregistered on purpose (ADR 0088, decision 1), and the request stays `launched`
until someone looks. Claude Code 2.1.353 made a blocking `SubagentStop` reliable: the subagent revises
its report and the parent sees only the final one (coo:1568 research, item 4).

## Prototype

`gate-hook.mjs`, registered as a **command** hook on `PostToolUse` (matcher `Bash`) and
`SubagentStop`:

1. **Bind.** On `PostToolUse` with a non-empty `agent_id`, a successful attach to an inline request
   (`ovld protocol attach … --execution-request-id <id>` in Bash, or a tool ending in
   `overlord_attach_session` with `executionRequestId`) records `(session_id, agent_id) → request`.
   Hooks inside a subagent carry the parent's `session_id` plus the subagent's `agent_id`
   (`connectors/adapters/claude/fixtures/subagent-identity.json`). The main agent (empty `agent_id`)
   never binds.
2. **Remind once.** On `SubagentStop` for a bound pair whose request is not delivered, it answers
   `{"decision":"block","reason":"[Overlord] Inline request <id> has not been delivered…"}` once per
   `(session, agent, request)`. It answers `{}` when the payload has no `session_id` or `agent_id`,
   the pair is unbound, the request is delivered, `stop_hook_active` is true, or it already reminded.
3. **Fail open.** Any error, bad input, missing state or non-zero exit answers `{}` with exit 0.
   Claude also stops honouring a `SubagentStop` block after 8 in a row.

`fake-ovld.mjs` stands in for `ovld protocol attach|deliver`; `scripted-api.cjs` drives the main agent
and each worker deterministically.

## Live results, Claude Code 2.1.353

`scripts/probes/claude-subagent-delivery-gate/run-probe.sh`, `claude -p` against a scripted Messages
API with isolated HOME and settings (recorded in `results-2.1.353.json`).

| Run                                              | Worker behaviour                                              | Observed                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `W1:R1:forget,W4:R4:none`                        | W1 attaches and reports without delivering. W4 never attaches | W1 blocked **once**, delivered after the reminder, its second stop passed as `delivered`. W4 stop `unbound`, never blocked. Parent saw W1's final report only |
| `W2:R2:ignore,W3:R3:delivers`                    | W2 ignores the reminder. W3 delivers before stopping          | W2 blocked once, second stop passed (`stop_hook_active` true, also covered by the once-marker). W3 never blocked (`delivered`)                                |
| `W1:R1:forget,W4:R4:none` with `GATE_FAIL=throw` | Hook throws                                                   | No block, no binding; both workers finished; main `MAIN DONE`                                                                                                 |
| `W1:R1:forget` with `GATE_FAIL=exit`             | Hook exits 1                                                  | No block; worker finished                                                                                                                                     |
| `W1:R1:forget` with `GATE_FAIL=hang`             | Hook never answers (5 s timeout)                              | No block; worker finished after the timeout                                                                                                                   |

Deterministic controls (`node --test scripts/probes/claude-subagent-delivery-gate/gate-hook.test.mjs`,
4 tests pass): MCP-tool attach binds; a delivered worker is never blocked; missing `session_id` or
`agent_id`; an unrelated subagent in the same session; the same `agent_id` in another session; the
main agent's own attach; a failed attach; retries without `stop_hook_active`; bad JSON; missing state.

### Not verified

- An `mcp_tool` SubagentStop hook (what the plugin would ship) and `${agent_id}` templating on
  SubagentStop. The fixture shows `${agent_id}` templating on PostToolUse only (2.1.329).
- `SubagentHandback` (auto mode only) and background subagents whose stop arrives after the parent's
  Stop. The probe's subagents ran in the foreground.
- A real attach through the hosted MCP gateway (`mcp__<connector>__overlord_attach_session`) and the
  real backend delivered check.
- Interactive sessions and Latch-hosted parents.

## What adoption needs

### ADR 0088 amendment (decision 1)

Today: "`SubagentStop` stays unregistered: a subagent's stop is not the end of the objective."
Proposed: `SubagentStop` is registered **only** to remind an inline worker bound to its own execution
request. A subagent that did not attach to an inline request is never acted on, so the original
reasoning still holds for subagents doing the parent's work. The reminder is once per session, agent
and request, fails open, and never blocks on `stop_hook_active`.

### ADR 0171 note

Inline runs gain one liveness signal: a bound subagent that stops undelivered is reminded once. It
still has no lease or terminal probe after attach, and an ignored reminder leaves the request
`launched` as today.

### Contract and component implications (minor)

| Component                                      | Change                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connector Layer, Claude plugin `hooks.json`    | Add `SubagentStop` as a fail-open `mcp_tool` hook (`onFailure: continue`) templating `session_id`, `agent_id`, `stop_hook_active`. Extend the PostToolUse matcher to the MCP attach tool name, or bind server-side (below). Bump connectors, regenerate capabilities, add live fixtures                   |
| CLI `hook-event`                               | New hook type `SubagentStop` (native mode) for Claude. Reuses the Stop `deliveryStatus` read with the bound session key; output `{decision: block, reason}` once                                                                                                                                          |
| CLI hook state                                 | Binding `(agent, native session, agent_id) → request and session key`, written by the attach command itself when it sees `CLAUDE_*` subagent identity, or by PostToolUse. Prefer writing it in `attach` from the attach response, so the session key comes from the server, not from parsing command text |
| `contract/protocol-commands.yaml` `hook-event` | `hookTypes` gains `SubagentStop`; a rule for the once-per-binding reminder and the fail-open cases                                                                                                                                                                                                        |
| `contract/protocol.md` native hook mode        | One paragraph, as above                                                                                                                                                                                                                                                                                   |
| Backend                                        | None. `SubagentStop` reads the same delivery status as `Stop` (read-only, records no event)                                                                                                                                                                                                               |
| Other connectors                               | None. Codex, Cursor, Antigravity and Pi have no equivalent subagent stop gate in use                                                                                                                                                                                                                      |

### Open questions before building

1. Can the attach command learn its `agent_id`? The Bash tool's environment in a subagent was not
   checked for an agent identifier. If it cannot, binding must stay in PostToolUse (command-text or
   MCP tool-input parsing), which is weaker than reading the attach response.
2. Should the reminder text name the objective display id? That needs the bound session key at
   SubagentStop time, which the CLI hook state can hold.

## Proposed objective (only if the team wants the gate)

**Ship the inline SubagentStop delivery reminder.** Amend ADR 0088 as above, add the `mcp_tool`
SubagentStop hook and the `hook-event` SubagentStop type, bind in `attach`, record live fixtures for
foreground and background subagents and for an MCP attach on Claude Code 2.1.353, and keep every
control in this plan as a test. Contract impact: minor.
