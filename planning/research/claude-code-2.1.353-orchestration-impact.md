# Claude Code 2.1.332–2.1.353: impact on agent orchestration

Objective coo:1568.g5w8, 20 December 2026. Research only, no production code changed.
Contract impact: none.

Checked against Overlord `6f6c3224` (contract 189.16.1), Latch `cb3b3df` and Claude Code **2.1.353** on
macOS. Sources: the Claude Code changelog, the docs at code.claude.com read on the same day, and the
live checks listed at the end. "Live" below means observed on this Mac. "Docs" and "changelog" mean
not reproduced here.

## Verdict

One change breaks a supported Overlord setting, and one existing defect makes wake alerts look like
user instructions. Nothing in this range breaks the default launch, the mailbox or the wake routes.

1. **A tool-list launch flag stops Claude at launch (item 10).** If `--allowedTools` or `--tools` is the
   last launch flag configured for Claude, the process exits 1 and the worker never attaches. Overlord
   puts the flags directly before the launch message, so Claude reads the message as another tool
   name. On 2.1.332 the same launch opened an idle session with no prompt, so it already failed, but
   differently. No launch script in this checkout uses such a flag.
2. **Wake alerts are stored as user follow-ups (item 6).** This is an Overlord defect, not a Claude Code
   change. A Latch alert to a Claude coordinator passes through `UserPromptSubmit`, and Overlord posts
   it as a `user_follow_up` event. Attach then lists it under `directives`, which agents are told are
   the user's directions. ADR 0180 says wake sends create no mission event.
3. **MCP events are not a usable wake path for Claude coordinators yet (item 5).**

## Orchestration paths on Claude Code

| Path                                   | How it starts                                                                                                            | How a message or delivery reaches it                                                                                                                              | Limits that matter                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Coordinator, interactive Latch session | `claude … <flags> <launch message>` (`cli/src/launch.ts:513-518`) with Latch's two `--plugin-dir` plugins                | Latch alert: runner → Hub → bridge `$.prompt.submit({ text, asUser: true })` (Latch `register.ts:180`). Or a background `inbox --wait-for`                        | No time limit on background commands (docs)                                                                               |
| Coordinator, Claude cloud              | The owner's conversation                                                                                                 | `claude -p <alert> --cloud <session> --output-format json` from the owner's Mac (`packages/core/service/claude-cloud-wake-runner.ts:87-99`). Or a background wait | Background commands stop after 30 minutes by default, 2 hours at most (docs)                                              |
| Worker, Latch session                  | Same launch as the first row                                                                                             | Mailbox checks at attach, update and heartbeat. Latch alert if one is routed                                                                                      | As the first row                                                                                                          |
| Worker, `-p` or Agent SDK              | **Overlord has no such launch.** It exists only if a person adds `-p` as a flag, or an agent starts a nested `claude -p` | `inbox --wait-for` only                                                                                                                                           | 10 minutes (prompt passed as text) or 30 minutes (stream input) by default. Background work ends when nobody reads stdout |

## Findings

| #   | Change                                           | Verdict                                                   | Why                                                                                        |
| --- | ------------------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | `Interrupt` hook                                 | **Opportunity**                                           | Works through our hook transport, but cannot separate a coordinator's stop from a person's |
| 2   | `model` and window size in hook inputs           | **Opportunity**, small                                    | Gives the window size, not how full it is                                                  |
| 3   | `UserPromptSubmit.attachments`                   | **Opportunity**, low value                                | Mailbox messages are text only                                                             |
| 4   | Blocking `SubagentStop`                          | **Opportunity**                                           | A delivery gate for inline workers is feasible                                             |
| 5   | MCP event subscriptions                          | **Constrains**: not viable now                            | Neither our gateway nor the session requirements fit                                       |
| 6   | Mid-turn messages count as the user's            | **No effect** from the change. Exposes an existing defect | No stream-json path, but alerts are submitted as the user                                  |
| 7   | `asyncRewake` cap, Stop `background_tasks`       | **No effect**                                             | We use no `asyncRewake`, and the Stop reminder blocks once                                 |
| 8   | Background work in `-p`, SDK and cloud           | **Constrains**                                            | `--wait-for 900` can outlive its host or its time limit                                    |
| 9   | 64 subagents, MCP tasks, Remote Control commands | **Constrains** (our own cap of 20). Rest: no effect       | We pin the old default                                                                     |
| 10  | Tool-list flags, Bash rules, hook warnings       | **Breaks** (tool lists). Rest: no effect                  | See above                                                                                  |

### 1. `Interrupt` hook (2.1.335)

Overlord registers only `UserPromptSubmit`, `PostToolUse` and `Stop`
(`connectors/adapters/claude/hooks/hooks.json`), and `hook-event` accepts only the first and last of
those (`cli/src/hook-event.ts:41`). An interrupted worker therefore stays `executing` and the
coordinator hears nothing.

| What stopped the turn                                                     | `source`  | `reason` | `via`      | Evidence                         |
| ------------------------------------------------------------------------- | --------- | -------- | ---------- | -------------------------------- |
| Esc in the terminal                                                       | `user`    | `stop`   | `terminal` | Live, through an `mcp_tool` hook |
| Agent SDK interrupt request                                               | `user`    | `stop`   | `client`   | Live                             |
| A plugin calling `$.turn.abort`, as Latch's Stop does (`register.ts:350`) | `system`  | `other`  | absent     | Live, `-p` and terminal          |
| Another Claude session                                                    | `session` | not seen | not seen   | Docs                             |

- **Can Overlord tell the coordinator?** Yes. An `mcp_tool` `Interrupt` hook receives all three fields.
- **Can it tell a coordinator's stop from a person's?** Not from the hook. A person pressing Stop on
  the phone goes through Latch and reads as `system`, the same as any other plugin. Latch would have to
  match the interrupt to its own stop request and say who asked. Overlord has no coordinator stop
  command today, so for now every `system` interrupt through Latch is a person or another plugin.
- The hook covers the main conversation only. It does not fire on exit, on API errors (`StopFailure`
  does) or when queued messages are sent with Ctrl+Enter (docs).
- **A plugin stop may not stop the work.** In both plugin-abort runs the foreground Bash command moved
  to the background, and its completion started a new turn. After Esc the command showed as
  interrupted. Latch should check this in its own Stop, because a stopped worker could resume.

### 2. `model` and `context_window` (2.1.345)

Live: `PostToolUse`, `Stop`, `SubagentStop` and `Interrupt` inputs carry
`"model":"claude-haiku-5-5","context_window":{"context_window_size":1000000}`. `UserPromptSubmit`
carries neither. The `mcp_tool` templates `${model}` and `${context_window.context_window_size}`
resolve.

There is no usage figure, so **context pressure cannot be read from hooks**. The status line payload
has `used_percentage` (changelog 2.1.336), and Overlord's status-line command already receives that payload but does not
use it. It is an opt-in setting, so it cannot be relied on for every worker. The useful part is
recording the model that actually ran, next to the one the objective requested. It should not drive
launch capacity.

### 3. `UserPromptSubmit.attachments` (2.1.348)

Each entry has a `type`, and can have a `media_type` and, for images, a `file_path` (docs). Files
mentioned with `@` are not listed. Briefs already have mission attachments, mailbox messages are
text, and wake alerts are fixed text. The only gap is that a follow-up with a pasted image is recorded
without the image. Uploading it would send a local file to the backend, so it needs an explicit
decision first. Not worth an objective now.

### 4. `SubagentStop` gate (2.1.353)

Live: a `SubagentStop` hook blocked a background subagent twice. Each time the subagent revised its
report, `last_assistant_message` held the new text, `stop_hook_active` became `true`, and the parent
received only the final version. These subagents did not use `SubagentHandback`, which is offered in
auto mode only, so the handback fix itself rests on the changelog. The hooks page still describes the
older behaviour.

This fits the **inline executor** (ADR 0171), where a subagent attaches to its own objective and
nothing notices if it finishes without delivering. A gate could block once with "deliver first".
Two things are needed:

- The hook carries the parent's `session_id` plus `agent_id`
  (`connectors/adapters/claude/fixtures/subagent-identity.json`). Overlord must map `agent_id` to the
  inline request. Our hook templates do not send it today.
- The gate must fail open. Claude overrides it after 8 blocks in any case.

ADR 0088 leaves `SubagentStop` unregistered on purpose, so this needs an amendment. A runner-launched
worker is a separate session and gains nothing.

### 5. MCP event subscriptions (2.1.349, 2.1.352)

**Not viable as a wake path for Claude coordinators today.**

| Requirement (docs)                                                             | Overlord today                                                                                                                                              |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server on MCP revision 2026-07-28 that offers events                           | Gateway answers `2025-11-25` and returns `-32601` for unknown methods, including `events/list` (`mcp/dispatch.ts:31`, `:497-501`). Same finding as coo:1562 |
| Server added directly. claude.ai connectors are not supported                  | The hosted gateway is also used as a claude.ai connector, as in this session                                                                                |
| Local, interactive terminal session                                            | Rules out cloud coordinators, the ones with the fewest alternatives                                                                                         |
| `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1` at start, Code Mode off                | Overlord sets neither                                                                                                                                       |
| Not in `bypassPermissions` or `dontAsk`. The person approves each subscription | Unattended coordinators cannot rely on it                                                                                                                   |
| Pro, Max or Ultra sign-in, no LLM gateway                                      | Not guaranteed                                                                                                                                              |

The changelog says subscriptions no longer end after 30 minutes in Remote Control, VS Code and Desktop
(2.1.352). The docs still state that limit and still require a terminal session, so treat both as
unsettled. A Latch-hosted coordinator already has alerts, and any local coordinator can run
`inbox --wait-for` in the background. Revisit when events leave beta, or when the gateway moves to
2026-07-28 for another reason.

### 6. Whose words is an injected message? (2.1.332)

The change concerns text sent to the Agent SDK or `claude -p` while a turn runs. Overlord and Latch
have no such path, so `isSynthetic` has no place to go.

| Injection                   | What the model sees                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Latch alert or human answer | Bare user text, because the bridge passes `asUser: true`. Without it Claude frames the text as "The <plugin> plugin sent a message" (type declarations) |
| Claude cloud alert          | An ordinary user message. The command has no way to mark it (`planning/feature-plans/claude-cloud-follow-up-evidence.md`)                               |

The risk is contained because alerts are fixed text and worker text never enters them. `asUser` is
right for a person's answer and wrong for an alert.

**Existing defect.** `hook-event` skips only prompts that start with `<task-notification>`
(`cli/src/hook-event.ts:105-113`).

- Live: a prompt submitted by a plugin with `asUser: true` fires `UserPromptSubmit`, and the payload has
  no field that names the plugin.
- Local run of `runNativeHookEvent` with a stub backend: all three alert texts gave `recorded: true`,
  while a `<task-notification>` was skipped.
- From code: the backend stores the prompt as `user_follow_up` (`packages/core/service/protocol.ts:1727`),
  and attach returns the newest ten such events as `directives` (`:905-908`). A coordinator that gets
  many alerts could push real user directions out of that list.

I did not write to a real mission, and found no stored example in the history of coo:1561 or coo:1562.
The Codex alert text (`packages/core/service/latch-wake-runner.ts:116`) goes through the same function
and is probably affected too.

### 7. `asyncRewake` cap and `background_tasks` (2.1.329, 2.1.333)

No Overlord or Latch hook uses `asyncRewake`. The Stop reminder blocks once per session and objective
and never when `stop_hook_active` is set (`cli/src/hook-event.ts:364-383`), far below the cap of 8.
It checks only a task's `status`, so listing Monitor scripts as `monitor` instead of `shell` changes
nothing.

- While any background command runs, including a forgotten dev server, the delivery reminder is
  deferred. That is by design for waits.
- `inbox --wait-for` cannot be used directly as an `asyncRewake` hook. Exit 2 is what wakes Claude, and
  our exit 2 means "no mail".

### 8. Background work without a host (2.1.333, 2.1.349, 2.1.353)

| Case                                                            | Result                                                                                                                  |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `-p`, prompt as text, 20-second background command that exits 2 | Live: Claude woke and saw exit code 2. JSON: `result` is the last turn, `earlier_results` holds the first               |
| Stream input, stdin closed, stdout still read, 45 seconds       | Live: finished                                                                                                          |
| Stream input, stdin and stdout closed, 45 seconds               | Live: **stopped**. stderr: "Nothing reads the output any more; stopping background tasks". A 15-second command finished |

- **The worker guidance does not fit a `-p` run.** Workers are told to run `inbox --wait-for 900` and
  escalate after it exits 2 (`packages/core/service/protocol.ts:291`). With a text prompt, the default
  limit is 10 minutes, so the wait is stopped before 15 and never returns 2 (docs). Passing the Bash
  `timeout` with the command raises it, up to 2 hours.
- **Cloud coordinators** have 30 minutes by default and 2 hours at most. `--wait-for` accepts 24 hours
  (`cli/src/commands/inbox-wait.ts:8`) and gives no hint of this.
- **Local Latch sessions** have no such limit.
- **Result parsing is safe.** The only place Overlord parses this output reads `ok` and `session_id`
  (`claude-cloud-wake-runner.ts:100-103`). `earlier_results` is an added field, and Overlord does not
  use `structured_output`.
- The long-`sleep` change does not apply: `inbox --wait-for` is not a `sleep` command.

### 9. Subagents, MCP tasks, Remote Control (2.1.347, 2.1.349)

- **Subagents.** Overlord pins `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=20` (`cli/src/launch.ts:333`). That
  matched the default and is now below it (64, or 32 with 4 GB of memory or less). Inline
  coordinators are held to 20. Keeping 20 is reasonable for load and cost, but it should be a decision.
  `CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION` (line 334) has done nothing since 2.1.224.
- **MCP tasks.** Only `overlord_deliver_session` and `overlord_record_work` allow them. A `-p` run does not
  wait for the result, but the gateway finishes the write and `overlord_delivery_receipt` confirms it.
- **Remote Control.** Alerts never start with `/`. No effect.

### 10. Launch arguments and permissions (2.1.333, 2.1.347, 2.1.348)

`buildAgentCommand` ends with `args.push(...flagArgs, launchMessage)` (`cli/src/launch.ts:517`). Flags
that take a list consume every following value until the next option.

| Last flag before the message                     | Result on 2.1.353                                                                             |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `--allowedTools "Read,Edit"`                     | Exit 1 in `-p` and in the terminal: "…was read as a value of --allowedTools, not as a prompt" |
| `--tools "Read,Edit"`                            | Exit 1                                                                                        |
| `--disallowedTools "WebFetch"`, `--add-dir /tmp` | The message is consumed as a value                                                            |
| `--allowedTools "Read,Edit"` then `--`           | Works, in `-p` and in the terminal                                                            |
| `--allowedTools=Read,Edit` as one argument       | Works                                                                                         |
| `--permission-mode auto`                         | Works                                                                                         |

- Typing `--allowedTools=Read,Edit` in Overlord does not help, because the flag parser splits it into a
  name and a value (`packages/contract/src/agent-launch-flags.ts:17-25`).
- Workaround now: put a single-value flag such as `--permission-mode auto` last.
- Fix: for Claude, insert `--` before the launch message. Latch inserts its `--plugin-dir` arguments
  right after the program name (`observer.rs:91-106`), so they stay ahead of it.
- The read-only Bash rule covers Agent SDK apps and the GitHub Action. Overlord launches neither.
- The new stderr warning is about managed hooks. Overlord parses stdout and reads stderr only after a
  failed cloud send. No effect.

### Also confirmed

`mcp_tool` hooks still reach tools that the server leaves out of `tools/list`. That was the open hazard
`hook-tool-unlisted-call` in `connectors/adapters/claude/harness-capabilities.yaml`, last verified on
2.1.329. This is one check, not a full rerun of the adapter fixtures, so `verifiedVersion` should not
move on it alone.

## Recommendations

| Order | Action                                                                                                                                                             | Size   | Contract impact        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ | ---------------------- |
| 1     | Insert `--` before the Claude launch message, with an argv test for each list flag                                                                                 | Small  | none                   |
| 2     | Skip Overlord's own alert texts in `hook-event`, for Claude and Codex. Share the prefix with `inboxAlert` so they cannot drift                                     | Small  | patch                  |
| 3     | Fit the wait guidance to the host: pass a Bash `timeout` at least as long as the wait, and keep waits within 30 minutes in cloud                                   | Small  | patch                  |
| 4     | Register `Interrupt` and tell the coordinator that a worker was interrupted, with the source as reported. Combine with Latch objective coo:1567.qzza for who asked | Medium | minor, with an ADR     |
| 5     | Prototype the inline delivery gate on `SubagentStop`                                                                                                               | Medium | minor, amends ADR 0088 |
| 6     | Decide the subagent cap (keep 20 or follow the default) and drop the dead variable                                                                                 | Small  | none                   |
| –     | Do not build MCP events, attachment upload or an `asyncRewake` wait now                                                                                            |        |                        |

For Latch: submit alerts without `asUser`, and check whether a command survives its Stop.

## Live checks

Disposable sessions on Claude Haiku 5.5 (`--model haiku`), user settings excluded, outer session
variables removed, no mission written. Scripts and recordings are in the objective's scratch folder and
are not kept.

Not tested: `SubagentHandback` itself, an interrupt from another Claude session, prompt attachments, the
10-minute, 30-minute and 2-hour limits, a cloud conversation, and a live MCP events subscription.
