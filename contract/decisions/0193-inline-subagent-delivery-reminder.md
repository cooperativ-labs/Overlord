# ADR 0193: Remind inline subagent workers to deliver at SubagentStop

- Date: 2026-12-20
- Status: accepted
- Related: 0087, 0088 (amends decision 1), 0171, 0192
- Contract impact: minor

## Context

An orchestrator that runs an objective inline (ADR 0171) usually hands it to a Claude
subagent. The subagent attaches with its execution request id and works in the parent's
session. If it stops without delivering, nothing notices: the parent's Stop reminder is about
the parent's own objective, `SubagentStop` was unregistered on purpose (ADR 0088, decision 1),
and the request stays `launched`.

Recorded live on Claude Code 2.1.353 (`connectors/adapters/claude/fixtures/subagent-stop-mcp-tool.json`,
prototype in `scripts/probes/claude-subagent-delivery-gate/`):

- An `mcp_tool` SubagentStop hook fires for each foreground subagent with the parent's
  `session_id`, the subagent's `agent_id`, and `stop_hook_active` templated as `"false"`, then
  `"true"` on the stop that follows a block. Answering `{decision: "block", reason}` makes the
  subagent continue; the parent sees only its final report.
- An `mcp_tool` PostToolUse hook on an MCP attach tool templates `tool_response` as the MCP
  content array, so the attach result (session key, `coordination.executionRequestId`) is
  readable there.
- A subagent's Bash environment carries the parent's `CLAUDE_CODE_SESSION_ID` and no agent
  identifier, so `ovld protocol attach` cannot learn which subagent ran it.

## Decision

1. **Bind at PostToolUse, in CLI hook state.** `hook-event` native mode accepts `PostToolUse`
   for Claude. In a subagent (non-empty `agent_id`) a successful attach to an inline request
   writes an owner-only binding keyed by agent, native `session_id` and `agent_id`, holding the
   execution request id, mission, objective and session key. An MCP attach (`mcp__*__overlord_attach_session`)
   is confirmed only when its response names the same `executionRequestId`. A Bash
   `ovld protocol attach --execution-request-id <id>` is confirmed by a receipt that attach now
   writes from the server response, keyed by the request id, so the command output is never
   parsed. The main agent never binds, and neither the launch environment nor the native-session
   index ever binds a subagent.
2. **Remind once at SubagentStop.** `hook-event` accepts `SubagentStop` for Claude. For a bound
   subagent it reads the existing Stop delivery status (`--hook-type Stop` with the bound mission
   and session key; read-only, no new backend type). While delivery is needed it answers
   `{decision: "block", reason}` once per session, agent and request; a delivered request
   removes the binding.
3. **Fail open.** Missing `session_id` or `agent_id`, an unbound or unrelated subagent,
   `stop_hook_active`, a backend error, a missing marker write and every hooks-server or CLI
   failure answer `{}`. Claude also stops honouring SubagentStop blocks after eight in a row.
4. **Plugin registration.** Two fail-open `mcp_tool` hooks: `overlord_hook_subagent_attach` on
   PostToolUse `Bash` (no tool response templated) and on `mcp__.*__overlord_attach_session`
   (Overlord's own attach result is the only templated tool response), and
   `overlord_hook_subagent_stop` on SubagentStop (identity and `stop_hook_active` only). The
   hooks server spawns `ovld protocol hook-event` only for a subagent's inline attach, or for a
   SubagentStop whose binding file exists.

ADR 0088 decision 1 is amended: `SubagentStop` is registered only for this reminder. A subagent
that did not attach to its own inline request is never acted on, so the original reasoning still
holds for subagents doing the parent's work.

ADR 0171 gains one liveness signal: a bound subagent that stops undelivered is reminded once. It
still has no lease or terminal probe after attach, and an ignored reminder leaves the request
`launched` as before.

## Consequences

- Other connectors are unchanged; none has an equivalent subagent stop gate in use.
- Not verified: background subagents (whose stop can arrive after the parent's Stop),
  `SubagentHandback`, interactive sessions and Latch-hosted parents.
- A Bash attach in a subagent still writes the native-session index under the parent's session
  id, as before this decision; that is unchanged here.
