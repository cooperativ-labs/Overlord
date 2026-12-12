# Objective discuss mode

Mission coo:1493. Status: proposal, nothing implemented.

Design boards: https://claude.ai/artifact/CJVX8jJzvNZ9PG1T3qKjvG

**Contract impact: minor** (recommended shape; see "Contract impact" for the one choice that would make it major).

## The problem

Every launch today is an execution session. The attach instructions say "immediately begin executing it… do not wait for more instructions", the launch message says "then immediately execute", and the Stop hook reminds the agent to deliver. There is no way to launch an objective whose point is to talk: the agent either races off and returns a report, or the person has to open an unmanaged terminal that Overlord knows nothing about.

Two cases need covering:

1. **Discuss first.** The objective is real work, but the person wants to talk it through before the agent starts.
2. **The discussion is the objective.** The outcome is an understanding, some decisions and perhaps new objectives. There is no report to deliver.

## What already exists

- `objectives.state = submitted` and `ovld protocol discuss-objective`: "Mark a draft objective submitted (signals in active discussion)". It only flips the state. It creates no session and gives the agent no instructions.
- `mission_events.type` values `discussion_summary` and `decision`. Attach already returns them as `directives`, so a later execution session sees what was agreed.
- `execution_requests.launch_mode CHECK IN ('run','ask')`. Every insert writes `'run'`; `'ask'` has never been used.
- `update --follow-up-intent discussion | execution | pending_delivery` for follow-up on delivered objectives.
- Every launch is already an interactive terminal in Latch. Latch's Conversation Hub serves the same session as structured chat items.
- OverlordMobile already has an objective chat over that Hub (`ObjectiveConversationView`, `LiveChatBinding`). It only resolves sessions for objectives that are launching, executing or pending delivery.

So the terminal, the mobile chat, the state and the event types exist. What is missing is a launch mode, agent instructions for it, endings that are not a delivery, and the UI to start and finish one.

## Proposal

### 1. Discussion is a launch mode, not a new state

Add a mode to the launch, and an optional default on the objective:

- `objectives.mode`: `execute` (default) or `discuss`. An objective written as "let's talk about X" is saved as `discuss`, so every surface offers "Start discussion" for it.
- `LaunchObjectiveBody.mode`: optional override for one launch. This is "Discuss first" on an `execute` objective.
- The mode is carried on the execution request (`launch_mode`) and on the agent session, and returned in the attach response as `session.mode`.

While a discussion is live the objective is `submitted` with a discussion session attached. This is what `submitted` was defined to mean. A new `discussing` state is the obvious alternative and I recommend against it: `objectives.state` is a closed vocabulary, so it is a major contract change, and installed mobile builds decode the state as a closed enum.

Because `submitted` also means "queued", clients cannot tell a live discussion from a parked one by state alone. Add an additive object to `ObjectiveDto`:

```
discussion: {
  status: 'live' | 'parked' | 'concluded',
  sessionId, startedAt, endedAt,
  awaitingReply: boolean,
  summary: string | null,
  decisionCount: number,
  createdObjectiveIds: string[]
} | null
```

Rules that follow:

- A discuss launch moves `draft → launching → submitted` on attach, not `executing`.
- `currentTerminalSession` is populated for a `submitted` objective with a live discussion session, so the mobile chat resolver can find it.
- An objective with a live discussion is not launchable a second time and is skipped by Run Queue dispatch.
- Run Queue and auto-advance never start a `discuss` objective on their own, because a discussion needs the person. They stop in front of it and raise attention ("Discussion waiting for you").

### 2. Three ways out

| Exit | Trigger | Objective | What is recorded |
| --- | --- | --- | --- |
| Wrap up | Person says "wrap up", or taps Wrap up | `discuss` objective: `complete`. `execute` objective: stays `submitted`, ready to run | `discussion_summary` event, `decision` events, any objectives added |
| Run it | Person says "run it", or taps Run it | `executing`, same session, then normal delivery | A `decision` event marking the switch |
| Park | Terminal ends or the person leaves | stays `submitted`, `discussion.status = parked` | Whatever was recorded so far |

A wrapped-up discussion has no delivery report, no changed-file review and no report draft. Its outcome card shows the summary, the decisions and the objectives it created. Mission status rules are unchanged: a mission whose objectives are all complete moves on as it does today.

"Reopen discussion" on a parked or concluded objective launches a new discuss session. Earlier decisions and summaries arrive as directives. Resuming the same native conversation through Latch's saved-chat resume is a later improvement.

### 3. Agent instructions

`assembleAgentInstructions` gains a `mode`. For `discuss` it swaps the workflow block and the CLI swaps the launch message.

Launch message:

> Attach to ovld mission {id} objective {id} in discussion mode, then open the discussion about {title}. Do not start the work.

Workflow block (replaces "Required Protocol Workflow"):

> This is a discussion session. The person is here and wants to talk this objective through with you. You are not being asked to do the work.
>
> 1. Read the objective and enough of the code or context to speak about it concretely. Then open the conversation: say what you understand the question to be, give your view, and ask the one question that matters most. Then stop and wait.
> 2. Do not change files, commit, or deliver. You may read anything and run read-only commands.
> 3. Ask questions in the conversation. Do not use `ovld protocol ask`; the person is already talking to you.
> 4. When something is settled, record it: `ovld protocol update --event-type decision --summary "<the decision>"`.
> 5. Propose new work as objectives. Add them with `ovld protocol add-objectives` only after the person agrees.
> 6. When the person wraps up, run `ovld protocol conclude-discussion --summary-file -` with a short summary of what was understood and decided. Then stop.
> 7. If the person tells you to do the work, run `ovld protocol begin-execution`. Follow the instructions it returns; from then on this is an execution session.

Two supporting changes:

- The Stop hook's `deliveryStatus` returns `needed: false` for a discussion session. Without this the harness nags the agent to deliver every time it stops to wait for a reply.
- In discussion mode a Stop means "waiting for the person". The backend sets `discussion.awaitingReply` from that hook event. No terminal bytes pass through Overlord.

Discussion mode is enforced by instruction in the first version. If files change during a discussion, the outcome card says so. Launching the harness in a read-only permission mode is possible per connector later.

### 4. Protocol and API additions

- `attach`: response gains `session.mode`; instructions vary by mode. No new flag; the mode comes from the launch.
- `conclude-discussion` (new): records the `discussion_summary`, ends the discussion, and completes the objective when its mode is `discuss`.
- `begin-execution` (new): moves the objective to `executing`, flips the session to `execute`, returns the execution workflow instructions.
- `ovld launch --discuss`, and `add-objectives` items accept `mode`.
- `POST /api/objectives/{id}/launch`: optional `mode`.
- `POST /api/objectives/{id}/discussion/end` (new): Wrap up or Park from a UI when the agent is gone or unresponsive. Records no summary of its own.
- `PATCH` objective: `mode`.
- MCP `overlord_launch_objective` and `overlord_add_objectives`: optional `mode`.

The existing `discuss-objective` command stays as it is: it marks a draft as under discussion from a chat that is not a launched session.

### 5. Surfaces

**Web and desktop.** The objective composer gets a Run / Discuss switch and the launch button reads "Start discussion". Launching opens the Latch terminal as today. A live discussion card shows "In discussion", whether the agent is waiting for a reply, and Open terminal, Wrap up, Run it, Park. A concluded one shows the outcome card.

**Desktop terminal.** No Latch change is needed. Overlord must keep declaring `agent` in the Latch manifest so the session has a chat connector, and must open a viewer for a discuss launch started on the desktop.

**Mobile.** The launch sheet gets the same switch. Starting a discussion from the phone queues the launch for the Mac with no viewer, then opens `ObjectiveConversationView` as soon as the session is online, instead of the mission panel. The chat header carries Wrap up and Run it. The resolver in `LiveChatBinding` accepts a `submitted` objective with a live discussion. Decisions and proposed objectives appear inline as cards.

Wrap up and Run it send a fixed message to the agent through the Hub, so the agent writes the summary or starts the work. If the Hub refuses or the session is gone, Wrap up falls back to `discussion/end`.

One session serves both devices: the terminal on the Mac and the chat on the phone are two views of the same Latch session, so a discussion started at the desk continues on the phone.

**Notifications.** A new notification type, "agent replied in a discussion", fires when `awaitingReply` turns true and the person has no surface open.

## Contract impact

**Minor**, on these conditions:

- No new `objectives.state` value.
- `execution_requests.launch_mode` reuses the existing `'ask'` value for discussion launches. Adding a `'discuss'` value to that closed vocabulary would be a **major** change. The wire and UI term is `discuss` either way; only the stored column keeps `ask`.

Additions: optional `objectives.mode` column and DTO field, optional launch body field, `session.mode` and `discussion` response fields, two protocol commands, one REST route, one notification type. An ADR is required (protocol.md, data/README.md and a migration change). The new allowed transition `submitted → complete` for a `discuss` objective goes in the ADR and in the state transition rules.

Impact by module:

| Module | Change |
| --- | --- |
| contract | protocol.md, protocol-commands.yaml, data/README.md, openapi.yaml, ADR, changelog |
| database | `objectives.mode` column, both dialects |
| packages/core | mode on launch and session, instruction variant, conclude and begin-execution, discussion projection, queue and auto-advance skip |
| backend | launch body, new route, Stop-hook delivery status, awaiting-reply signal, notification |
| cli | `launch --discuss`, launch message, two protocol commands |
| connectors | discussion commands and skill text for each adapter; conformance manifests regenerated |
| mcp | `mode` on launch and add-objectives tools |
| automations | objective lifecycle rules: discuss objectives are not auto-started |
| webapp, desktop | switch, card states, outcome card |
| mobile (sibling repo) | launch sheet, resolver, chat header actions, outcome screen |
| Latch | none |
| docs | CLI reference, launch docs |

## Delivery order

1. **Protocol and CLI.** Mode on launch, attach instructions, `conclude-discussion`, `begin-execution`, Stop-hook change. Usable end to end with `ovld launch --discuss` in a terminal.
2. **Web and desktop.** Switch, live card, outcome card.
3. **Mobile.** Launch sheet, auto-open chat, header actions, outcome screen.
4. **Follow-ons.** Reply notifications, Run Queue attention, native conversation resume, optional read-only launch flags.

## Decisions needed

1. **State.** Reuse `submitted` plus a `discussion` object (recommended), or add a `discussing` state (major, breaks installed mobile builds until they update).
2. **Stored launch mode.** Reuse `'ask'` (recommended, minor) or add `'discuss'` (major).
3. **Wrap-up of an `execute` objective.** Return it to the queue ready to run (recommended), or run it straight away.
4. **Read-only.** Instruction only in the first version (recommended), or launch the harness in a read-only permission mode from the start.
