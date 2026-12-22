# Agent Protocol

## Goal

Port the `ovld protocol` lifecycle so every agent interacts with Overlord through one stable contract, regardless of connector or UI.

## Design Requirements

- Protocol commands are the authoritative agent interface.
- The same operation should be callable from the CLI, future web API, and future MCP surface.
- Drift between surfaces should be treated as a bug.
- Agents must attach first and deliver last.
- Protocol commands must be safe to call from shell hooks and agent runtimes.
- Protocol commands must handle special characters via `--summary-file -`, `--question-file -`, and `--payload-file -`.

## Required Protocol Commands

### Auth And Project Resolution

For MVP, auth commands can be local no-ops or diagnostics, but command names should be reserved for compatibility.

Requirements:

- `agent-catalog`: read the effective authorized workspace agent and model catalog with `--workspace-id` or `--project-id`. It returns models, reasoning options, and defaults as JSON.
- `auth-status`: report local runtime readiness and whether an interactive local identity or `USER_TOKEN` is being used, without printing token secrets.
- `discover-project`: resolve project from current working directory, explicit directory, or project identifier. When `.overlord/project.json` lists multiple projects, the result is the `isPrimary` project plus additive `linkedProjects`.

`USER_TOKEN` authentication is a modular expansion feature. When enabled, protocol requests may authenticate with a user-owned token that initially confers all permissions of the creating user. Future token scopes should restrict that user's permissions rather than grant additional access.

### Mission Creation And Discovery

Requirements:

- `create`: create a draft mission/objective without attaching. `--unassigned-to-project`
  explicitly creates an account-owned unassigned capture; otherwise `--project-id`
  is required (the retired `--inbox` alias is rejected with 400). `prompt` and `record-work` still require a resolved project.
  `--auto-advance` / `--no-auto-advance` map to authoritative Run Queue
  membership (default off). `--objectives-json` items may set per-objective
  `autoAdvance`; the deprecated compatibility projection is derived from live
  queue membership. Items may also set `agent`, `model`, and `reasoningEffort` (model and effort require
  `agent`), and `--objective-agent` / `--objective-model` / `--objective-reasoning-effort` supply that launch
  selection for items naming no `agent` of their own — so a mission is created
  with its first objective already assigned instead of needing a second
  objective appended just to name an agent. These are distinct from `--agent`,
  which records creation provenance only. `--objective-instructions <text>` /
  `--objective-instructions-file <path|->` carry the instructions and
  `--objective-summary <text>` / `--objective-summary-file <path|->` the
  human-facing summary of a single objective (with `--objectives-json`, set
  per-item `"instructions"` and `"summary"` instead). See "Objective
  Instructions and Summary" below.
- `prompt`: create a mission and attach or queue execution immediately. It takes
  the same per-item `agent` / `model` / `reasoningEffort` and `--objective-agent` /
  `--objective-model` / `--objective-reasoning-effort` selection as create; its
  `--agent` names the attaching agent for the session.
- `load-context`: read mission context without creating a session. Optional
  `--objective-id` returns that objective as the current one instead of
  rediscovering the mission's active objective — required on a mission running
  objectives in parallel, where unpinned rediscovery returns
  `ambiguous_active_objective`. Objective summaries include `assignedAgent`,
  `model`, `reasoningEffort`, and `resourceKey`; null values indicate the
  corresponding project default, so the agent can verify the assignment.
- `list-deliveries`: read one addressed mission's newest-first normalized
  `MissionDeliveriesDto` page (`{ items, total, limit }`), including verification/follow-up
  text and normalized delivery evidence without exposing raw payload JSON.
  `items` is capped at 200; `total` is the matching count before that cap.
- `launch-objective`: launch one objective as an agent (`requested_source: agent`; `--agent` defaults to the assigned agent; never resumes a Run Queue)
- `launch-objectives`: orchestrate a mission by launching 1–20 objectives in the supplied order with per-objective executors (`default`, `target`, or `inline`: a `delegated` reservation the orchestrator's subagent attaches to with `--execution-request-id`) and per-item results
- `list-execution-targets`: read-only list of launchable execution targets and the default executor
  or display id. It requires `--agent` and preserves the existing
  `execution_request:create` authorization, launchability, target-selection,
  sibling, and active-request idempotency rules; it does not attach the calling
  agent or claim a runner request.
- `reorder-objectives`: replace a mission UUID's complete order of unstarted
  (`draft`/`submitted`) objectives using the UUID list in
  `--ordered-objective-ids-json`. It retains the existing `objective:update`
  authorization, rejects duplicate, missing, extra, or non-queued ids, keeps
  launching/active/complete positions fixed, and returns the full objective list.
- `run-queue`: return all live queues and entries for `--project-id` (UUID,
  slug, or name), `--objective-id`, or `--mission-id`, optionally narrowed with
  `--queue`. It is a read of delivery-driven sequencing state, not a direct
  launch command.
- `reorder-run-queue`: atomically replace one queue's complete entry order.
  Every live entry must appear exactly once; running and dispatched entries
  cannot move. It requires `execution_request:create`.
- `queue-objective`: enqueue or move an objective UUID/display id through the
  existing Run Queue service. Optional `--queue`, `--after`, `--front`, and
  one-based `--position` control placement; entries never select a target.
- `dequeue-objective`: remove an objective UUID/display id from live queue
  membership; an already-unqueued objective is an idempotent no-op.
- `retry-queue-entry`: clear one held entry's hold and reset its attempt budget
  so the dispatcher tries it again. Address it with `--objective-id` or
  `--entry`; an entry already dispatched or running is refused.
- `create-run-queue`, `update-run-queue`, `delete-run-queue`, and
  `reorder-project-run-queues`: manage queue definitions through the existing
  Run Queue service. New queues start paused; resume one explicitly or use
  direct Run on a queued objective to begin dispatch. These are `project:update`
  operations and require a full-scope token; mission-lifecycle tokens can still
  perform entry operations.
- `connect`: create a lightweight session key without full context. Optional
  `--objective-id` pins the session to that objective.
- `search` returns `SearchResponseV3` with matched objectives and deliveries
  grouped under each mission. `--response-version 3` is optional. Ranked search
  spans one selected organization, reports applied filters and truncation, and never
  proves absence. `--reference <token> --project-id <ref>` (contract v155) is a
  separate exhaustive mode: every live mission in that one project whose live
  objective text contains the case-sensitive whole token (for example a
  `kb-feature:<origin>/<workspace>/<node uuid>` Knowledgebase Feature reference),
  in mission-id order with `statusType` and matching objectives, paged by
  `--limit` (1-100, default 50) and `--cursor` until `complete` is true. It accepts
  only `--workspace-id`, `--limit`, and `--cursor` besides the project and rejects
  ranked flags.
- `discuss-objective`: mark a draft objective submitted. Optional
  `--objective-id` names which draft when a mission holds more than one; the
  objective must be in `draft` state.
- `add-objectives`: append ordered objectives to a mission. Each JSON/file item
  may select its `agent` and `model` (`model` requires `agent`); omitted fields
  retain project launch-preference defaults, and `--objective-agent` /
  `--objective-model` / `--objective-reasoning-effort` supply the default for
  items omitting `agent`. It uses the
  same `autoAdvance` JSON field and `--auto-advance` / `--no-auto-advance` Run
  Queue mapping as create, and the same per-item `"summary"`.
- `update-objective`: accepts `--title` to replace or clear the custom title
  without changing the instruction text, maps `--auto-advance` /
  `--no-auto-advance` to queue membership, and can edit instruction text on
  draft objectives. `--summary <text>` / `--summary-file <path|->` set
  the summary (empty removes it) and `--summary-request
  summarize|regenerate|retry` asks Overlord to write one (not combined with
  `--summary`); both are draft-only for agents. Context and update
  responses include the assigned agent, model, reasoning effort, and resource
  key. Use `--resource <key>` on a draft or submitted objective before an
  execution request is in flight. Pass `--resource ""` to use the project
  default. If a key is unlinked, the error lists the project's linked keys.
  `--objective-agent` reassigns the objective, with `--objective-model` /
  `--objective-reasoning-effort` checked against the workspace agent catalog
  (400 `unknown_model`, 400 `unsupported_reasoning_effort`).
  `--expected-revision <n>` is the objective revision the caller read; a stale
  value answers 409 `objective_conflict` and writes nothing.
  The update response also carries the summary state and a top-level
  `warnings` array. The returned `autoAdvance` field is deprecated and derived
  from `queueEntry`.
- `delete-missions` and `delete-objectives`: atomically soft-delete one to 100
  unique mission or objective UUID/display-id references from
  `--mission-ids-json` / `--objective-ids-json` (or the matching file flag).
  Both require `--confirm`. Before passing that flag, an agent must show the
  fully resolved target list to the user and receive an affirmative response.
  Any duplicate, missing, deleted, or unauthorized target rejects the complete
  request without deleting a subset. Mission deletion also deletes live child
  objectives; objective deletion removes live Run Queue membership.
- `record-work`: record already-completed chat work as a review mission with completed objective and delivery record.

### Objective Instructions and Summary

An objective has two texts. Do not swap them. The **instructions**
(`--objective-instructions`, item `"instructions"`) are the complete brief the
executing agent receives, usually the long text. The optional **summary**
(`--objective-summary`, item `"summary"`) is a short human-facing overview,
usually the short text: one to three prose paragraphs in Simplified Technical
English style that open with the goal and close with the done-when sentence,
about 120 words (a target, not a cap). Attach, load-context and launch prompts
are instruction-only; the summary is never sent to the executing agent. When it
is omitted, Overlord writes one for long (280+ characters) agent-written
objectives, with or without an attached session.

- Swap guard (warning only): a summary at least 3 times as long as its
  instructions (and 400+ characters) returns an `objective_fields_swapped`
  warning saying the texts look swapped, naming both fields; a weaker signal
  (1.5 times longer, or headings, numbered steps or a `Done when:` label over
  short instructions) returns the same code saying they may be swapped. Both
  texts are always stored as written. Objective item keys `objective` and
  `description` are refused with their replacements. Unknown flags return
  `invalid_input` naming the supplied flags.
- Agents may write summaries or request them only on `draft` objectives
  (400 `summary_not_editable`). People edit them in any state in the app.
- While a person's removal is in force, agent text is not stored (warning
  `summary_suppressed`) and agent summarize/regenerate is refused (409
  `summary_suppressed`). Only a person's Summarize turns summaries back on.
- `retry` re-requests only a failed generation (409 `summary_not_failed`).
  Instructions under 280 characters are not summarized (409
  `summary_not_eligible`).
- Responses carry advisory `warnings` (`{ code, message, rule?, excerpt?,
  suggestion? }`, code `summary_style` or `summary_suppressed`). On
  `create` / `add-objectives` they sit on the matching created objective; on
  `update-objective` they are top-level. The text is stored as written.

### Addressing A Mission Or An Objective

Every subcommand that accepts `--mission-id` also accepts `--objective-id`
(objective UUID or `{mission.display_id}.{display_key}`).

An objective **display** id spells its parent mission — `coo:756.k7xm` contains
`coo:756` — so `--mission-id` may be omitted whenever one is supplied. The
client CLI derives it before sending the request, and the backend derives it
again from the request body, because hosted MCP and direct REST callers never
pass through the CLI. An explicit `--mission-id` always wins and must name that
objective's own mission.

An objective **UUID** names no mission, so `--mission-id` stays required with
one.

```bash
ovld protocol attach --objective-id coo:756.k7xm
ovld protocol update --objective-id coo:756.k7xm --summary "..."
ovld protocol deliver --objective-id coo:756.k7xm --summary "..."
```

This is what makes reconnection work on a mission running more than one
objective: the mission id alone no longer identifies a unit of execution, and
commands that rediscover "the active objective" return
`ambiguous_active_objective` until one is named.

The CLI fills `--objective-id` in from `OVERLORD_OBJECTIVE_ID` (and the
recovered launch bootstrap) on session-scoped subcommands, so an Overlord-launched
agent rarely types it. `update-objective` and `discuss-objective` deliberately
never inherit it: on the first, the id names the row being mutated, and on the
second, the environment points at the executing objective when the command wants
a draft.

For `load-context`, `read-context`, `attachment-list`, and
`attachment-download-url`, an explicit `--mission-id` (or positional mission)
selects the read independently of a different inherited objective. Environment
and bootstrap objective fallback is retained only when no mission is explicitly
selected or the objective's parent mission display id matches it. Opaque UUIDs
cannot establish that match locally: pass `--objective-id` explicitly to pin a
read selected by mission UUID, or when the inherited objective is a UUID.
Explicit objective/mission pairs are still validated by the backend. Matching
display-id pins and reads with no explicit selector retain their defaults.
`read-context` reads mission-wide shared data; `list-deliveries` is mission-wide
and never inherits an objective. `changes` can synchronize the attached ledger
and keeps its execution-scoped rules, as do lifecycle and mutation commands.

Cross-mission reads do not attach, change objective state, update the active
mission pointer or session cache, or redirect subsequent updates and delivery.
Permissions and unpinned active-objective discovery still apply: `load-context`
can return `no_active_objective` or `ambiguous_active_objective`; explicitly name
the target objective when needed.

```bash
# Keep the current execution binding while reading another authorized mission.
ovld protocol load-context --mission-id coo:700
```

The reference grammar lives in `@overlord/contract`
(`parseObjectiveRef`, `formatObjectiveDisplayId`,
`missionDisplayIdFromObjectiveRef`) and is re-exported by `@overlord/database`;
no surface carries a private copy of it.

### Session Lifecycle

Requirements:

- `attach`: start the working session and return full context. Optional `--objective-id` (UUID or `{mission.display_id}.{display_key}`) pins the session to that objective. When `--objective-id` or `--execution-request-id` is present, attach must not rediscover another objective from mission state. `--mission-id` is required only when it cannot be derived (see [Addressing](#addressing-a-mission-or-an-objective)). A fresh attach (and a fresh `connect`) records the identified executing agent and any reported model on the objective; the CLI infers native Codex or Claude Code when `--agent` is omitted, and reattaching with an existing session key leaves the assignment unchanged.
- `update`: post progress, discussion/decision events, optional declared paths, and follow-up execution transitions.
- `heartbeat`: update liveness and transient telemetry without creating a mission event.
- `ask`: post a blocking question and stop work.
- `deliver`: finish work, store the summary, artifacts, and delivery report, mark objective complete, and move mission to review.
- `hook-event`: record connector lifecycle events. `Stop` is a read-only delivery-status read, `Interrupt` (Claude Code) records who stopped a turn, and native mode uses Claude `PostToolUse` and `SubagentStop` to remind an inline subagent to deliver. `UserPromptSubmit` records follow-up user activity without requiring a live session and without reopening execution.
- `resume-follow-up`: explicitly reopen a completed objective for post-delivery implementation follow-up, returning a new session key.

The Codex app-server supervisor sends remote tool approvals through its session channel.

### Shared Context And Attachments

Requirements:

- `read-context`: read persistent shared context.
- `write-context`: write persistent shared context.
- `add-artifact`: create a mission artifact during a turn without delivering
  (same rules as REST `POST /api/missions/:id/artifacts`). Requires `--type`,
  `--label`, and at least one of `--content-text`/`--content-text-file` or
  `--external-url`. Optional `--session-key` stamps session/objective
  provenance; optional `--objective-id` does the same when there is no live
  session, and `--session-key` wins when both are present. Delivery may still
  attach additional artifacts later.
- `update-artifact`: revise an existing mission artifact's label, Markdown
  content, and/or HTTP(S) URL in place (same rules as REST
  `PATCH /api/missions/:id/artifacts/:artifactId`). Requires
  `--expected-revision` for optimistic concurrency; does not require a session
  key so a later objective or follow-up can update an artifact created earlier.
- `attachment-list`: list visible objective attachments.
- `attachment-download-url`: get an authenticated download URL. Pass
  `--output <path>` to have the CLI download it with its existing authentication
  into a new local file. The URL alone is not accessible to plain `curl`; agents
  should use `--output` rather than read or print credential files.

`attachment-prepare-upload`, `attachment-finalize-upload`, and `attachment-upload-file` are not
implemented as `ovld protocol` subcommands today — only `attachment-list` and
`attachment-download-url` exist. Do not build against the other three as a requirements spec;
treat them as an unbuilt upload path if that work is picked up later.

### Runner, Device, And Project Resource Management

Runner queue/device/project-resource operations are not part of the agent
protocol. They are management surfaces:

- `ovld runner once|start|status|clear|clear-all` uses `/api/runner/*` REST
  endpoints to claim and update execution requests.
- `ovld create-project` and `ovld add-cwd` use project REST endpoints to create
  projects and register checkout paths.

Agents should treat objective execution as: attach to a mission, report progress,
ask when blocked, and deliver. They should not claim queue work through
`ovld protocol`. A user-facing PM or orchestrating agent may use
`launch-objective` or `launch-objectives` to create execution requests, but it
still may not claim queue work. These launches record `requested_source: agent`
and never start or resume a Run Queue: running `ovld protocol launch-objective`
by hand no longer starts the objective's queue (only the web-app Run button
does). A launch that succeeds while an unpaused queue holds waiting objectives
of the same mission pauses that queue and reports it in `pausedQueueIds`.

## Attach Response Requirements

`attach`, `connect`, and `prompt` should accept optional native session
attribution with `external-session-id`. When the flag is omitted, the CLI may
auto-detect known agent session IDs from harness environment variables or
connector hook caches and store the result in `agent_sessions.external_session_id`.
Runner-launched agents may also carry `OVERLORD_EXECUTION_REQUEST_ID` and
`OVERLORD_OBJECTIVE_ID`; the CLI forwards them as `--execution-request-id` and
`--objective-id` during `attach` so the backend pins that objective and can link
`execution_requests.launched_session_id` to the created session. When either pin
is present, attach must not rediscover another objective from mission state.
`attach` and `load-context` also accept optional `executionTargetId`; the CLI
uses it when it knows the local execution target so context assembly can resolve
project resource paths for that target. This is additive and may be omitted.

`attach` must return:

- Mission metadata.
- Current objective metadata, including objective ID, instruction text, and
  optional `resourceKey`.
- The mission's other objectives in order as `objectives: [{ displayId, state, objective }]`
  (completed instructions capped at 600 characters).
- Session object with `sessionKey`.
- `directives`: the newest 10 `user_follow_up`, `decision`, and `discussion_summary` events of
  the current objective. `history`, `previousObjectives` and `futureObjectives` are absent;
  full instructions and event history remain available through `load-context --objective-id`.
- Artifacts.
- Attachments visible to the active objective.
- Shared context.
- `projectResources` when available: the project's logical resources resolved
  for the relevant execution target.
- Concise `agentInstructions` with workflow guidance and pointers to structured fields.
- Pending objective information when relevant.

`projectResources` entries have this shape:

```ts
{
  resourceKey: string;
  label: string | null;
  isPrimary: boolean;
  isCurrent: boolean;
  path: string | null;
  state: string;
}
```

`path` is absolute on the session's execution target when known, and null when
the target is unknown or has no row for that logical resource. `state` mirrors
the latest target resource observation for that row, or `unknown`.

The agent instructions should include:

- Mission ID.
- Objective ID.
- Objective title or fallback label.
- Project identifier/name.
- Where to find the objective body and related context in the structured JSON.
- Required protocol workflow instructions.
- A `Project Resources` section when the project spans multiple logical
  resources. It identifies the current resource and sibling resources available
  on the same execution target, and instructs agents to treat siblings as
  read-only context unless a future objective launches in that resource.

## Update Requirements

`update` fields:

- `session-key`
- `mission-id`
- `summary` or `summary-file`
- `phase`
- `event-type`
- `payload-json`
- `external-url`
- `external-session-id`
- `begin-follow-up-work`
- `follow-up-intent`
- `paths` or `paths-file` (declared outputs native capture missed)

Post-delivery discussion vs execution:

- Connector `UserPromptSubmit` hooks should call `hook-event` for ordinary user
  follow-up messages. This appends `user_follow_up` activity and does not change
  objective state.
- When the user explicitly asks for more implementation after delivery, agents
  should run `ovld protocol resume-follow-up --mission-id <mission-id> --objective-id <objective-id>`
  to transition the completed objective to `pending_delivery` and get the fresh
  key for progress and delivery. Use the delivered IDs from the recovery message.
- A bare `attach` must not silently reopen a completed objective.
- `resume-follow-up` reuses the existing completed objective rather than adding
  a new objective when the user is asking for a correction or update to the
  delivered work.

Changed-file tracking requirements:

- Changed-file capture is mechanical, not agent-enumerated. Connector callbacks append bounded
  metadata to an owner-only objective/session ledger; `update`, `changes`, and `deliver` drain it
  through `sync-changes`.
- Capture requires an explicit objective-bound session. CWD only normalizes paths and never
  selects an objective.
- A native edit path records `declared_edit` (Native) evidence only when the connector codec
  decodes a successful outcome. Failed, blocked, and cancelled calls add no path; unknown and
  partial outcomes record `outcome_unavailable` / `outcome_partial`. Shell callbacks record
  `shell_activity_unverified` and other pathless callbacks `direct_path_unavailable`; neither
  claims a path. No worktree-wide VCS delta is used as attribution.
- `--paths a,b` / `--paths-file <path|->` (a JSON string array) declare known shell, script, and
  generator outputs, deletes, and both rename endpoints that capture missed. They are recorded as
  `agent_declared` (Declared) before the lifecycle request and never downgrade native evidence.
- Ledger insertion rejects absolute paths outside the checkout, parent traversal, symlink
  escapes, ignored and Overlord-managed paths, and oversized input. Only normalized
  workspace-relative paths, source, observation time, bounded hook health, and session capture
  binding/callback state reach the backend.
- Changed files are upserted by objective, resolved resource, and normalized path across
  sessions. Repeated observation refreshes the last observed time.
- There is no per-file explanation input; `--change-rationales-*`, `--changed-files-*`, and the
  `changeRationales` / `changedFiles` payload fields are rejected. Missing paths or capture gaps
  produce bounded warnings and never reject the lifecycle transition.

Supported phases:

- `draft`
- `execute`
- `review`
- `deliver`
- `complete`
- `blocked`
- `cancelled`

Supported event types:

- `update`
- `user_follow_up`
- `alert`
- `discussion_summary`
- `decision`

## Delivery Requirements

`deliver` must support:

- `summary`
- `artifacts`
- `paths` / `paths-file` (optional declared outputs)
- `payload-json`
- `payload-file`
- `payload-json.deliveryReport` / `payload-file.deliveryReport` (optional versioned agent evidence)

Delivery rules:

- A summary is the only required delivery content. Write it by behavior or component: outcome,
  why, verification, and limitations, including any capture gap the agent could not reconcile.
  Delivery-report evidence and artifacts are optional annotations.
- Do not store generic `file_changes` artifacts, and do not enumerate every changed file.
- The CLI drains objective-ledger evidence before delivery. Sync warnings, unavailable hooks,
  and missing paths never reject delivery.
- Delivery accepts no changed-file, observed-dirty-path, no-file-change, rationale, or
  rationale-skip input.
- Delivery is the final review boundary, but it should not be the first time Overlord learns which files changed during the session.
- Delivery moves the active objective to `complete`.
- Delivery moves the mission to review unless another explicit status is requested later.
- Delivery may trigger auto-advance for the next objective.
- After delivery, implementation work must not continue until follow-up execution is explicitly started.
- `payload-json` / `payload-file` may include `deliveryReport: { schemaVersion: 1, agentReport }`.
  `agentReport` accepts `humanActions`, `tradeoffsMade`, `knownRisks`, `deferredWork`,
  and `assumptions`; each missing array becomes `[]`. Human actions are for concrete
  work outside the agent's completed changes and must never include Git actions or
  routine review/testing. Suggestions are optional follow-up beyond the current objective.
  Exclude work required to finish it, work already planned, and human rollout actions.
  The operator can add the suggestion to the current mission or create a new mission.
  Each item is an object `{ title, change, location, doneWhen }`, bounded to 80, 400, 200,
  and 200 characters respectively. All four fields are required. String items,
  malformed objects, and overlong fields reject the submission with `invalid_input`
  (contract v166). The composer preserves eligible items verbatim. See
  `ovld protocol update --help` or `ovld protocol deliver --help` for the writing rule and example.
  Known risks are only credible, consequential failures the delivered change creates or
  materially increases: a functional regression or data loss; a security or authorization
  issue, including an intentional change to who can access or modify something, or to which
  identity or permissions govern an action, that merits review; or a meaningful performance,
  capacity, or operating-cost regression under realistic workloads. Report one only if
  knowing it could change whether the PM ships, narrows the rollout, or prioritizes
  follow-up. Each entry concisely says what could happen, who or what is affected, what
  makes it plausible, whether it was observed or inferred, and what decision or follow-up it
  warrants. An empty list is normal. Routine verification gaps belong in the summary's
  verification notes and rollout steps in `humanActions`, unless they point to a specific,
  credible, consequential failure; skip generic caveats and speculative scenarios. Boundary
  examples: "The Postgres suite was not run" is a verification note, while "the new index
  build takes a write lock on mission_items and can stall production delivery writes for
  minutes" is a risk; "Run the migration before deploying" is a human action, while "if the
  backend deploys before the migration, every delivery write fails on the new non-null
  column" is a risk; an intentional expansion such as "workspace members can now delete
  project webhooks" is a risk for PM review. The canonical wording is
  `packages/contract/src/known-risk-guidance.ts`.
  Each human action carries a required `action`, an expected
  `reason` and `category`, an optional `blocking`, and, whenever they exist, `command`
  (the exact command or setting), `verify` (how the operator confirms it worked), and
  `link` (an HTTP(S) URL or repository-relative path). Write
  `"Add GEMINI_API_KEY to the production backend service on Railway."` with a `command`
  and `verify`, not `"Set up the env var for Gemini."`. The protocol stores a
  deterministic presentation immediately; delivery does not wait for an AI provider,
  and the compose worker always adds `deterministic_rule` actions for new migrations,
  `.env.example` edits, dependency manifests, and CI workflow files even when the agent
  reported none.

### Change Evidence Preflight

Before delivering, the agent reads captured evidence once:

- `ovld protocol changes --objective-id <display id>` synchronizes every locally known ledger of
  the objective, then returns `LocalObjectiveChangesDto` (`scope: local_objective_sessions`):
  synced and pending paths deduplicated by path, capped at 200 with a pre-cap `total` and
  `truncated`, sync counts, capture binding, and warnings computed per session so a newer
  healthy session cannot hide an earlier gap. With no matching local session it reports
  `coverage: unavailable`, not an empty list.
- `ovld protocol objective-changes --objective-id <display id>` (hosted MCP `overlord_changes`)
  returns `ObjectiveFileChangesDto` (`scope: server_objective`): synchronized evidence across
  every session, resource, and device, with persisted capture diagnostics. It cannot see
  unsynchronized local rows. It needs no attach and mutates nothing.

Neither read inspects or classifies the shared worktree. The agent then declares only files it
knows it changed that capture missed, and writes the summary.

## Record-Work Requirements

`record-work` exists for work already completed in the current chat without an attached session.

Requirements:

- Create a mission directly in review.
- Create a completed objective.
- Store a delivery summary.
- Store artifacts and the delivery report if provided.
- Record a `changed_files` row with `agent_declared` provenance and no resource for every
  explicit `declaredPaths` entry (`--declared-paths-json|file`), so the review panel matches a
  normal delivery.
- Store delivery and changed-file records without requiring an `agent_sessions` row; session attribution is null for `record-work`.
- Enqueue the standard delivery compose job so the Gemini delivery summary runs exactly as it does for a normal `deliver`.
- Accept the whole submission as a single `--payload-json` / `--payload-file` envelope (`{ objective, summary, title, declaredPaths, artifacts, deliveryReport }`), with explicit flags overriding envelope fields.
- Do not use it for in-progress work.

The exact submission format is documented in the shared connector reference at
`connectors/core/overlord-mission/reference/record-work.md`.

## Acceptance Criteria

- Agents can complete the full lifecycle using only `ovld protocol`.
- `attach` gives enough context for a new agent session to continue work without reading prior chat.
- Follow-up messages from hooks are preserved as events.
- Delivery with only a summary succeeds; unknown flags fail with `invalid_input` naming them.
- Protocol payloads can be sent via stdin to avoid shell quoting failures.
- Local MVP command names remain compatible with future HTTP/MCP surfaces.
