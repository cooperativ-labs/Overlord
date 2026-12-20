<!-- GENERATED FILE — DO NOT EDIT. Source: harness-capabilities.yaml. Regenerate with `yarn connectors:capabilities`. -->

# Claude Code — Overlord agent-session capabilities

**Adapter** `claude` · **Codec** `claude` · **Integration shape** `callback` · **Capability tier** 0 (Unsupported)

**Harness version verified** `2.1.353` · **range** `>=2.1.328` · **scheme** `semver`

**Descriptor digest** `f07f8bf6c51a56f37ffe8cb926fcc76182300551dcde904713f2e78bf001fd4d`

> The tier is derived from passing fixtures, never authored. `unsupported` means the harness
> cannot do it — do not attempt it. `not-implemented` means it is buildable and unbuilt: that is
> your work. `unverified` means find out first. `supported` without a passing fixture is a CI
> failure, not a claim.

## Session binding

| Field | Value |
| --- | --- |
| Status | ✅ supported |
| Source | `payload` |
| Field | `session_id` |
| Evidence | fixtures: `fixtures/normalize-post-tool-use-shell.json` |

Every hook body carries `session_id`, so binding needs no environment cooperation and works identically for the first event of a session and the thousandth. The native session id is a correlation alias only: authorization and mission scope come from the verified channel credential, never from cwd and never from an unverified native id. `CLAUDE_CODE_SESSION_ID` remains available in tool subprocesses and is used by `attach`, but the payload field is the one the push path depends on because it is present on the path that actually needs it. The `mcp_tool` hooks template it into the tool input as `${session_id}`. Recorded on 2.1.329 (fixtures/subagent-identity.json): hooks inside a subagent or fork carry the parent's `session_id` plus `agent_id`/`agent_type`, so their work binds to the parent's mission; compaction keeps the `session_id`; a nested `claude -p` gets its own id.

The native session id is a **correlation alias only**. Authorization and mission scope come
from the verified channel/session credential; neither the working directory nor an unverified
native id is a binding authority.

## Decision hold

| Field | Value |
| --- | --- |
| Status | 🚧 not-implemented |
| Harness ceiling | none documented |
| Evidence | tracked as `latch-engine` |

Tool decisions remain in the native harness.

## Mutation-window evidence

| Field | Value |
| --- | --- |
| Classification | `post-only` |
| Executable fixture | `fixtures/mutation-window-evidence.json` |

Recorded completion-side write evidence lacks a matching pre/post call pair. A directly named native edit path normalized by the Claude codec as `file.edited` records objective-bound, non-exclusive `declared_edit`/`direct` evidence. Codec-normalized read, search, and fetch callbacks are silent no-ops. Mutation-capable callbacks without a normalized edit path, plus shell, generic, unknown, and unmapped callbacks, record unavailable evidence health.

A completion callback path normalized by the connector-owned codec as `file.edited`
records objective-bound, non-exclusive `declared_edit`/`direct` evidence.
Codec-normalized read, search, and fetch callbacks are silent no-ops. Mutation-capable
callbacks without a normalized edit path, plus shell, generic, unknown, and unmapped
callbacks, record unavailable evidence health.

## Saved freeform chat resume

**Status** ✅ supported · **Evidence** Latch docs/INTEGRATIONS.md#claude-code

**Native command** `claude --resume <session-id>`

**Verified version** `2.1.330`

fixtures: `fixtures/saved-chat-resume.json`

## Capabilities

| Capability | Status | Native | Evidence |
| --- | --- | --- | --- |
| `observe.prompt` | ✅ supported | `UserPromptSubmit` | fixtures: `fixtures/normalize-user-prompt-submit.json`, `fixtures/native-payload-shapes.json` |
| `observe.toolCall` | 🚧 not-implemented | `PreToolUse` | tracked as `agent-session-phase-2` |
| `observe.toolResult` | 🚧 not-implemented | `PostToolUse` | tracked as `latch-engine` |
| `observe.fileEdit` | ✅ supported | `PostToolUse` | fixtures: `fixtures/normalize-post-tool-use-write.json`, `fixtures/normalize-post-tool-use-notebook.json`, `fixtures/post-tool-use-parity.json`, `fixtures/post-tool-use-capture.json`, `fixtures/hook-capture-fail-open.json`, `fixtures/native-payload-shapes.json` |
| `observe.sessionLifecycle` | 🚧 not-implemented | `SessionStart` | tracked as `latch-engine` |
| `decide.shell` | 🚧 not-implemented | `PermissionRequest` | tracked as `latch-engine` |
| `decide.mcp` | 🚧 not-implemented | `PermissionRequest` | tracked as `latch-engine` |
| `decide.fileWrite` | 🚧 not-implemented | `PermissionRequest` | tracked as `latch-engine` |
| `decide.anyTool` | 🚧 not-implemented | `PreToolUse` | tracked as `latch-engine` |
| `decide.universal` | 🚧 not-implemented | `PermissionRequest` | tracked as `latch-engine` |
| `answer.structuredQuestion` | ❓ unverified | `Elicitation` | tracked as `agent-session-verify-claude-elicitation` |
| `answer.persistentAllow` | 🚧 not-implemented | `PermissionRequest.decision.updatedPermissions` | tracked as `agent-session-standing-permissions` |
| `terminal.concurrentAnswer` | ⛔ unsupported | — | The native permission prompt is drawn only after the hook returns, so nobody can answer in the terminal while Overlord holds the decision. Holding is simultaneously the only way to answer remotely and the reason the terminal cannot participate. (evidence: `connector-harness-taxonomy.md#12-the-axis-that-actually-matters`) |
| `terminal.statusSurface` | ✅ supported | `statusLine` | fixtures: `fixtures/status-line-payload.json`, `fixtures/status-line-opt-in.json`, `fixtures/status-line-side-effect-free.json` |

### Capability notes

- **`observe.prompt`** — The UserPromptSubmit `mcp_tool` hook calls `overlord_hook_user_prompt_submit`, which runs `ovld protocol hook-event --hook-type UserPromptSubmit` and posts `user_follow_up` mission events. It fails open (fixtures/hooks-fail-open-registration.json). There is no separate mechanical agent-session event stream.
- **`observe.toolCall`** — Deliberately unregistered in Phase 1. PreToolUse is decision-capable: registering it for observation alone would put a script in front of every tool call for no benefit a PostToolUse registration does not already provide, while inheriting the blast radius of the decision path. It lands with the codecs that can actually use it.
- **`observe.toolResult`** — The protocol PostToolUse callback forwards bounded mutation evidence to the local objective ledger, but it does not expose a general tool-result event stream.
- **`observe.fileEdit`** — The PostToolUse `mcp_tool` hook calls `overlord_hook_post_tool_use`, which forwards the rebuilt native payload to local `capture-change` only when `OVERLORD_OBJECTIVE_ID` resolves an exact active-session binding, and always answers `{}` (fails open). A directly named Write/Edit path normalized by the Claude codec as `file.edited` records non-exclusive `declared_edit`/`direct` evidence. Codec-normalized read, search, and fetch callbacks are silent no-ops; mutation-capable callbacks without a normalized edit path, plus shell, generic, unknown, and unmapped callbacks, record unavailable evidence health. Mechanical agent-session observation is not a live Overlord path.
- **`observe.sessionLifecycle`** — No Overlord session-lifecycle registration ships.
- **`decide.universal`** — The native Claude prompt owns approvals.
- **`answer.structuredQuestion`** — Elicitation/ElicitationResult hook events exist in the binary but their request and response shapes were not read. Write the fixture before relying on them.
- **`answer.persistentAllow`** — Structurally available, deliberately unbuilt. A standing permission grant needs its own design, confirmation, audit language, and RBAC review before any remote surface offers it.
- **`terminal.statusSurface`** — Claude Code's `statusLine` command runs `ovld status-line --agent claude --payload-file -`, which shows the bound mission and objective (display ids and titles) and whether the session is awaiting an answer or approval, blocked on a question, or delivered. The binding comes from the native-session index under the payload `session_id`, else the launch environment; an unbound session prints nothing and makes no network call. The command answers from an owner-only local snapshot and refreshes a stale one in a detached, lock-guarded process. A plugin cannot ship a status line, so `ovld agent-setup claude --status-line` (or a yes at its prompt) adds it to the user's settings and never replaces an existing one. Verified live on 2.1.329. The hook `statusMessage` field is unrelated: it is static spinner text with no session-binding predicate, and Overlord does not use it.

## Hazards

| Hazard | Severity | Verification | Mitigation | Tracked as |
| --- | --- | --- | --- | --- |
| `shipped-stop-hook-inert` | medium | verified | implemented | fixture `fixtures/hook-stop-fail-open.json` |
| `hook-tool-unlisted-call` | medium | verified | required | `coo:1323.2ewy` |
| `hook-server-no-fallback` | medium | verified | implemented | fixture `fixtures/probe-fail-open-disconnect.json` |
| `fork-and-subagent-identity-unknown` | medium | verified | implemented | fixture `fixtures/subagent-identity.json` |
| `subagent-stop-unregistered` | medium | verified | implemented | fixture `fixtures/subagent-stop-background.json` |
| `subagent-stop-inline-reminder` | medium | verified | implemented | fixture `fixtures/subagent-stop-mcp-tool.json` |
| `nested-session-inherits-launch-env` | medium | verified | implemented | fixture `fixtures/hook-nested-session-gate.json` |
| `overlord-inbox-alert-recorded-as-follow-up` | medium | verified | implemented | fixture `fixtures/inbox-alert-prompt.json` |
| `interrupted-turn-invisible` | medium | verified | implemented | fixture `fixtures/interrupt-esc.json` |

**`shipped-stop-hook-inert`** — Fixed in coo:1323. The old Stop script called `ovld protocol hook-event --hook-type Stop`, which the CLI rejected, and gated on a `MISSION_ID` the pod did not set. The Stop hook is now an `mcp_tool` call: it binds through the launch environment or the native-session index that `attach` writes, `hook-event` accepts Stop and returns delivery status, and the reminder blocks at most once per session and objective. Failures fail open.

**`hook-tool-unlisted-call`** — The hooks server omits its hook tools from `tools/list` so the model never sees them, and Claude Code still calls them from `mcp_tool` hooks (verified on 2.1.329). That behavior is undocumented. A release that validated hook tools against `tools/list` would break every Overlord hook, and in channel-bound launches would deny every permission request. Doctor warns when Claude Code is newer than `verifiedVersion`; the probe must be re-run on each `verifiedVersion` bump.

**`hook-server-no-fallback`** — Claude Code has no fallback from a failed `mcp_tool` hook to another hook, so when the hooks server is not connected (no `node` on PATH, server disabled in `/mcp`, plugin not installed) follow-up capture, file capture and the Stop reminder silently stop while the session keeps working. Mitigated: these hooks fail open (fixtures/probe-fail-open.json for a server that never connected, fixtures/probe-fail-open-disconnect.json for a connection or session lost mid-session, which 2.1.353 can block unless the hook sets `onFailure: "continue"`; every plugin hook sets it), `ovld agent-setup claude` and `ovld doctor` report a missing or disconnected server with the fix, and the overlord-mission skill tells the agent to use the `ovld protocol` CLI.

**`fork-and-subagent-identity-unknown`** — Resolved (coo:1323.n938). Recorded on 2.1.329: every hook fired inside a subagent, including a `fork` subagent, carries the parent's `session_id` and adds `agent_id` and `agent_type`; `${agent_id}`/`${agent_type}` template the same values into an `mcp_tool` input and `""` in the main agent. PreCompact, PostCompact and the post-compaction SessionStart keep the `session_id` (main-thread compaction carries no `agent_id`). Binding by `session_id` therefore routes subagent and fork work to the parent's binding, which is correct because they work on the parent's objective, and a binding survives compaction. Only the inline subagent delivery reminder keys on `agent_id` (ADR 0193, `subagent-stop-inline-reminder`).

**`subagent-stop-unregistered`** — Resolved (coo:1323.n938); `SubagentStop` stays unregistered on purpose. Recorded on 2.1.329: the main `Stop` fires while background subagents still run and lists them in `background_tasks`; each subagent's end fires `SubagentStop` (parent `session_id` plus `agent_id`); Claude then wakes the main agent with a harness-written `<task-notification>` prompt through UserPromptSubmit, and that turn ends in another main `Stop` with `background_tasks` empty. So the main Stop does run after subagent work completes. A subagent's stop is not the end of the objective, so the reminder waits for the main session. The Stop hook templates `background_tasks`; while one is running, the delivery reminder is deferred to the later Stop, and `hook-event` never records a `<task-notification>` prompt as a user follow-up. Since ADR 0193 `SubagentStop` is registered for one narrow case only, the inline subagent delivery reminder (`subagent-stop-inline-reminder`); every other subagent stop answers `{}`.

**`subagent-stop-inline-reminder`** — Inline workers (ADR 0171) are usually Claude subagents that attach to their own execution request in the parent's session; one that stops without delivering left the request `launched` unnoticed. Recorded on 2.1.353: an `mcp_tool` SubagentStop hook fires with the parent `session_id`, the subagent `agent_id` and `stop_hook_active` ("false", then "true" after a block), and a block makes the subagent continue; a subagent's Bash environment has no agent identifier. So a PostToolUse after a subagent's successful inline attach (MCP attach response naming the same request, or the receipt `ovld protocol attach --execution-request-id` writes) binds (session, agent_id) to the request, and its SubagentStop is blocked once per (session, agent, request) while the Stop delivery status says undelivered (ADR 0193). Missing identity, unbound or unrelated subagents, delivered requests, `stop_hook_active` and every error answer `{}`. Not verified: background subagents, SubagentHandback, interactive and Latch-hosted parents.

**`nested-session-inherits-launch-env`** — A `claude -p` started from a Bash tool of a launched session gets its own session id (2.1.317+, and on 2.1.329 even with `CLAUDE_CODE_DISABLE_NESTED_SESSION_ID=1`), so it never matches the native-session index. But it inherits the launch environment (mission, objective, session channel), which bound it to the parent's mission: its prompt would be recorded as the user's follow-up, its Stop could be told to deliver the parent's objective. Mitigated: Claude Code exports `CLAUDE_PID` to tool processes but not to MCP servers, so a hooks server that sees a `CLAUDE_PID` other than its own parent belongs to a nested session. Its follow-up and Stop hooks then ignore the launch binding (it may still bind through the index under its own id if its agent attaches); file capture keeps the launch objective because the nested process edits the same checkout for the same objective. Limit: a session launched by an `ovld` process that itself runs inside a Claude Code tool inherits that outer `CLAUDE_PID` and is treated as nested.

**`overlord-inbox-alert-recorded-as-follow-up`** — Overlord wakes an idle Claude coordinator with a fixed inbox alert (Claude cloud through `claude -p --cloud`, Latch through its queue). Live on 2.1.353, UserPromptSubmit reports the alert verbatim in `prompt` with no field naming a sender, so it was recorded as a `user_follow_up` and could push real user directions out of attach's newest-ten `directives`. Mitigated (coo:1566.eefn, ADR 0191): one shared definition builds every alert and matches only a whole alert text; `hook-event` skips a match as `harness_notification` for Claude and Codex. A person's prompt that only starts like an alert is still recorded.

**`interrupted-turn-invisible`** — Esc (or a plugin, another session or Latch) stops a Claude turn without a Stop event, so an interrupted worker looked busy: its coordinator was not told and mission-status showed nothing. Mitigated (coo:1566.zqmz, ADR 0192): the plugin registers the 2.1.335+ Interrupt hook as a fail-open `mcp_tool` hook (`overlord_hook_interrupt`); `hook-event --hook-type Interrupt` records one `alert` mission event per session and prompt with `by` person, session, system or unknown and the raw source, reason and via, writes one coordinator `interruption` notice, and mission-status shows `worker.interruption`. A Latch-hosted stop reads `system` in the raw hook; Latch's own requester is not read yet. Versions before 2.1.335 ignore the registration (validate warns, other hooks kept).

## Native decision shape

_No decision shape declared._

## Unbound-session negative test

Fixture: `fixtures/unbound-session.json` — proves what this adapter's registered
integrations do in a session with no Overlord binding, in an unrelated directory.

