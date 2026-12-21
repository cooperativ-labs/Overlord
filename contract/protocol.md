# Overlord agent protocol

Part of the Overlord contract. [CONTRACT.md](CONTRACT.md) defines its scope, precedence and change protocol.

Machine-readable command names, flags and response shape versions are in
[protocol-commands.yaml](protocol-commands.yaml).

## Component Registry

### 1. Protocol Layer

**Stable identifier**: `protocol`
**Reference spec**: this document and [protocol-commands.yaml](protocol-commands.yaml); design background (non-normative): [`cli/docs/03-agent-protocol.md`](../cli/docs/03-agent-protocol.md)

Owns:

- Per-command flag validation. The backend uses allowlists generated from the command flag declarations in `protocol-commands.yaml`. For a supported command, unknown keys in `flags` or `fileInputs` return HTTP 400 `invalid_input` naming the keys. A declared flag still must satisfy the command’s value and combination rules.
- All `ovld protocol` subcommand names and their required/optional flags
- The `packages/core/` protocol/service core source package: shared service functions, repository helpers, and generated database types used by protocol, REST, CLI tests, and database harnesses; its read-only local-target/Latch bridge type and pure-helper surface is also consumed by the Desktop Shell bridge implementation and the webapp bridge caller through their declared seam
- Session lifecycle: `attach → (update|heartbeat)* → (ask|deliver)`
- `resolveObjectiveRef`: accepts an objective UUID or `{mission.display_id}.{display_key}` public id (e.g. `coo:756.k7xm`); rejects a bare mission id and a wrong separator (`:`, `|`, `-`). Protocol `attach` accepts optional `--objective-id` (same forms). When `--objective-id` or `--execution-request-id` is present, attach pins to that objective and must not rediscover via mission state. `--mission-id` may be omitted when `--objective-id` is a full display id; an objective UUID still requires it. Unpinned attach that would have to choose among two or more equally ranked active objectives (`executing`, else `launching`, else `pending_delivery`) returns 409 `ambiguous_active_objective` instead of guessing. Session-channel bind never falls back to a mission-wide unbound channel when an objective id is known.
- Objective parallelism: new missions have `missions.allow_parallel_objectives` set to true; existing missions retain their stored setting. When true, two objectives on the same mission may execute concurrently on any resource, including the same one — the Runner Layer separates same-resource pairs with per-objective branch/worktree isolation, and a mission that runs without worktrees shares its single checkout by design. Deliver does not move the mission to `review` while any objective is still `launching` / `executing` / `pending_delivery`.
- Context assembly format returned by `attach`, including additive `displayKey` / `displayId` on `ObjectiveSummary`
- Objective context summaries returned by `attach` and `load-context` include `assignedAgent`, `model`, `reasoningEffort`, and `resourceKey` so agents can verify execution assignment
- A fresh `attach` or `connect` records the identified executor in the objective's existing assignment as part of creating the session. The CLI supplies the native Codex or Claude Code identity when available and `--agent` is omitted. CLI and MCP callers can declare the executor explicitly. An explicitly bound launching or launched request supplies its agent when the caller provides no executor. Missing, blank, `unknown`, and the generic `hosted-mcp` transport label do not identify an executor. Without an identified executor the objective's assignment and launch settings are preserved. When the executor changes, the objective model is the reported model if supplied and is cleared otherwise. For the same executor, an omitted model preserves the selected model. A change of agent or model clears the old reasoning effort. These writes use the existing attach authorization and objective change feed. A reattach with an existing session key does not change the objective assignment.
- `update-objective` accepts optional `--title` to replace or clear a custom objective title independently of instruction text; title edits are allowed in any objective state. `update-objective` and hosted MCP `overlord_update_objective` use the existing `objective:update` authorization and the shared objective service
- Objective instructions and summaries (ADR 0059, renamed by ADR 0083): an objective has two texts. The **instructions** are the complete brief the executing agent receives; the **summary** is a short overview for people that is never sent to the agent. `create`/`prompt` take `--objective-instructions` / `--objective-instructions-file` (or positional text) and `--objective-summary` / `--objective-summary-file` for the single-objective form, and per-item `instructions` (required) and `summary` in `--objectives-json`; `add-objectives` takes the same item fields; `update-objective` takes `--instruction-text` / `--instruction-text-file`, `--summary` / `--summary-file` (empty text is Remove) and `--summary-request summarize|regenerate|retry`. Renamed JSON item keys `objective` / `description` are refused with 400 `invalid_input` naming the replacement. Every create and agent summary write checks for a swap and warns, never refuses: a summary at least 3 times as long as its instructions and at least 400 characters (the texts look swapped), or more than 1.5 times and at least 240 characters, or headings, numbered steps or a `Done when:` label over instructions shorter than 400 characters (they may be swapped), is stored as written with an `objective_fields_swapped` warning. Agent summary writes and summary requests are allowed only on `draft` objectives (400 `summary_not_editable`); while a person's removal is in force agent text is not stored (warning `summary_suppressed`) and agent Summarize/Regenerate is refused (409 `summary_suppressed`); only a person's Summarize or Regenerate clears removal. Responses carry advisory `warnings` (`summary_style`, `summary_suppressed`, `objective_fields_swapped`): on each matching created objective for `create`/`add-objectives`, top-level for `update-objective` and `prompt`. The summary is presentation only: `ObjectiveSummary` (attach, load-context, create results) and launch prompts never include it
- `create`, `prompt`, and `add-objectives` return the persisted mission/objective DTOs so callers can verify each objective's assigned agent, model, resource, and queue/auto-advance settings. CLI creation prints the structured Protocol response. The CLI also prints server-returned swap warnings for `create` and `prompt` to stderr.
- CLI read selector precedence: `load-context`, `read-context`, `attachment-list`
  and `attachment-download-url` inherit a launch objective only when no mission
  is explicitly selected or its display id matches the objective's parent.
  An explicit mission flag or positional mission otherwise suppresses environment
  and recovered-bootstrap objective fallback; opaque UUIDs require an explicit
  objective to pin a mission-selected read. Explicit objective/mission pairs
  retain service-layer validation. `list-deliveries` remains mission-wide and
  never inherits an objective. Reads never attach or change execution bindings;
  lifecycle and mutation fallback rules are unchanged. This CLI fallback fix
  changes no command signature, response, authorization, schema or contract
  version; Protocol/Core, REST, Auth, Database, connectors, Runner, MCP, Desktop,
  Web, Mobile, Automations and extensions require no implementation changes.
- Delivery payload structure and validation rules
- Versioned delivery-report evidence and deterministic/pending presentation in `deliveries.payload_json`, with optional asynchronous Gemini composition of `presentation` only
- Objective/session-ledger changed-file synchronization, optional update,
  delivery, and record-work declared paths, and bounded session capture
  diagnostics. Accepted changed-file and capture-diagnostic writes
  emit scoped `entity_changes` in the same transaction so the changed-file-first
  REST projection refreshes without scanning a worktree
- Idempotency key scope naming for protocol operations (`protocol.*`)
- In-place mission artifact updates via `ovld protocol update-artifact` / `POST /api/protocol/update-artifact`, which apply the same editable-field and revision rules as REST `PATCH /api/missions/:id/artifacts/:artifactId` without requiring a live session key
- Mid-turn mission artifact creation via `ovld protocol add-artifact` / `POST /api/protocol/add-artifact`, which creates an artifact without a delivery using the same `createArtifact` service as REST `POST /api/missions/:id/artifacts`; an optional session key stamps session/objective provenance when present
- Run Queue agent operations: `queue-objective`, `dequeue-objective`, `retry-queue-entry`, `run-queue`, `reorder-run-queue`, `create-run-queue`, `update-run-queue`, `delete-run-queue`, and `reorder-project-run-queues` use display-id/project resolution and the existing queue service. Hosted MCP and connector shims expose the same agent surface through `overlord_queue_objective`, `overlord_list_run_queues`, `overlord_reorder_run_queue`, and `overlord_manage_run_queue`. Entry membership, entry ordering, and entry retry require `execution_request:create`; queue-definition lifecycle requires `project:update`. `queue-objective` accepts queue, predecessor, front, and rank placement without selecting an execution target, and prefers an explicit `--queue`, a predecessor's queue, or the objective's current queue first; otherwise it targets the objective's own mission queue, falls back to the project default only when the mission has no queue, and creates the mission queue on demand when neither exists
- `autoAdvance` is a deprecated compatibility view derived from live Run Queue membership. Protocol creation and update auto-advance options enqueue/dequeue; responses derive this field from live membership, including attach and creation responses. The legacy storage columns are retained for schema compatibility and current writers leave them untouched. Removing the wire options and storage columns requires a major contract change
- Per-item `agent` and `model` launch selection for `create`, `prompt`, and
  `add-objectives`: the optional fields persist to the new objective's existing
  `assigned_agent` and `model` columns; `model` requires a non-empty `agent`,
  while omitted fields preserve the existing project launch-preference defaults.
  All three commands additionally accept `--objective-agent` / `--objective-model`,
  which seed only the items that name no `agent` of their own and are distinct
  from `--agent` (creation provenance, and the attaching agent on `prompt`)
- Explicit project routing for agent-created work: Protocol `create`, `prompt`,
  and `record-work` never infer a project. Normal creation requires
  `--project-id`; the non-executing `create` command may create an account-owned
  inbox item only with `--unassigned-to-project` (the former `--inbox` alias is
  retired and refused with 400 `invalid_input`, ADR 0054). Hosted MCP exposes the same deliberate choice as `projectId` or
  `unassignedToProject: true`; its dedicated inbox tool is explicit by name.

Does NOT own:

- Connector installation (→ Connector Layer)
- Database schema (→ Database Layer)
- Authentication mechanism (→ Auth Layer)
- Runner queue/device/project-resource management commands (→ CLI / Runner / REST Layers)

### Protocol requirements

Command names, flags and response shapes are in
[protocol-commands.yaml](protocol-commands.yaml). These requirements apply across them.

- **Addressing.** Every subcommand that accepts `--mission-id` also accepts
  `--objective-id` (objective UUID or `{mission.display_id}.{display_key}`). An objective
  display id spells its parent mission, so `--mission-id` may be omitted whenever one is
  supplied: the client CLI derives it before sending the request, and the backend derives
  it again from the request body, because hosted MCP and direct REST callers never pass
  through the CLI. An explicit `--mission-id` always wins and must name that objective's
  own mission. An objective UUID names no mission, so `--mission-id` stays required with
  one. The CLI fills `--objective-id` in from `OVERLORD_OBJECTIVE_ID` (and the recovered
  launch bootstrap) on session-scoped subcommands; `update-objective` and
  `discuss-objective` never inherit it. Cross-mission reads do not attach, change
  objective state, update the active mission pointer or session cache, or redirect
  subsequent updates and delivery. The reference grammar lives in `@overlord/contract`
  (`parseObjectiveRef`, `formatObjectiveDisplayId`,
  `missionDisplayIdFromObjectiveRef`) and is re-exported by `@overlord/database`; no
  surface carries a private copy of it.
- **Session lifecycle.** `heartbeat` updates liveness and transient telemetry without
  creating a mission event. `ask` posts a blocking question and stops work. `deliver`
  stores the summary, artifacts, and delivery report, marks the objective complete, and
  moves the mission to review. `hook-event` records connector lifecycle events;
  `UserPromptSubmit` records follow-up user activity without requiring a live session and
  without reopening execution. `resume-follow-up` explicitly reopens a completed objective
  for post-delivery implementation follow-up, reuses that objective rather than adding a
  new one, transitions it to `pending_delivery`, and returns a new session key. A bare
  `attach` must not silently reopen a completed objective, even when it is pinned by
  an objective id or a runner launch request. Resuming uses the new session key for
  subsequent work and preserves the launch request's original session binding.
  After delivery, implementation
  work must not continue until follow-up execution is explicitly started. Remote permission
  requests originate in the Codex app-server supervisor.
- **Private conversation references (ADRs 0122 and 0123).** Attach binds the launch
  channel and execution request to the resolved session. For a live Codex
  control-plane channel, the internal capture service requires the channel
  credential, the exact attached session, the original attaching member and
  the runner's matching claim on a local target. The trusted supervisor must
  supply its observed root thread. Ambient aliases and explicit protocol
  target flags confer no capture authority. Commit emits an `agent_session`
  change scoped to workspace, project, mission and objective with the
  `conversation_links` field marker. Attach accepts no capture input and
  returns no conversation links. On a supported Mac, the private supervisor
  uses its scoped REST channel heartbeat to submit the exact attached session,
  verified root thread, and local device fingerprint. The CLI supplies the
  session ID through an owner-only local receipt after native-root attach.
  A missing receipt, unsupported profile, or refused capture preserves normal
  session lifecycle. Hosted MCP and ordinary native hooks submit no reference.
- **Queue work.** Runner queue, device, and project-resource operations are management
  surfaces, not part of the agent protocol. Agents never claim queue work through
  `ovld protocol`; a user-facing or orchestrating agent may use `launch-objective` or
  `launch-objectives` to create execution requests (see "Agent-orchestrated launch").
- **Attach response (ADR 0069).** `attach` and `resume-follow-up` return compact execution
  context (`attach-response-v4`): mission metadata; the full current `objective`;
  `objectives: [{ displayId, state, objective }]` in mission order, excluding the current
  objective and empty-instruction slots; and `directives`, the newest 10 events of this
  objective of types `user_follow_up`, `decision`, and `discussion_summary`, newest first
  (created time descending, id descending to break ties). Filtering occurs before the limit.
  Completed sibling instruction text is capped at 600 characters including `… [truncated]`;
  other siblings retain full text and all siblings retain their real lifecycle state.
  `history`, `previousObjectives` and `futureObjectives` are absent. Full instructions
  and explicit event history remain available through `load-context --objective-id`;
  that read and ordinary `ObjectiveSummary` consumers retain their existing shape.
  The session with `sessionKey`, artifacts, current-objective attachments, shared context,
  optional `projectResources` and mission-summary editing baseline are retained.
  `agentInstructions` names the new context fields and
  is the first top-level key, states that it takes precedence over an installed Overlord
  skill or plugin, and is worded for the caller's connection method: `attach` and
  `resume-follow-up` accept an optional `--connection-method cli|mcp` (default `cli`); MCP
  servers send `mcp`, and the rules then name Overlord MCP tools and payload fields and no
  CLI command or flag. Both forms remind agents working in a writable checkout to use
  the launch-provided `OVERLORD_TMPDIR` when available under that checkout’s `.overlord/tmp/`,
  or create and use `.overlord/tmp/` at the checkout root, and to pass that directory
  explicitly to tools that default to a system temp folder. When the launch provides
  `OVERLORD_TMPDIR/disposable/`, agents may put intermediates there that can be removed
  after delivery. A continuing CLI harness renews protection before opening follow-up work.
  Runner-launched
  agents carry `OVERLORD_EXECUTION_REQUEST_ID` and `OVERLORD_OBJECTIVE_ID`, which the CLI
  forwards as `--execution-request-id` and `--objective-id` so the backend pins that
  objective and links `execution_requests.launched_session_id` to the created session.
  When the session's project has shared attach instructions, the service reads the current
  stored value and appends it under `## Project Attach Instructions` in `agentInstructions`,
  following any personal instructions. The project guidance is subject to the required
  protocol workflow. Both connection methods use the same project text, including on reattach
  and follow-up resume. `load-context` and `connect` omit that section.
  `attach` and `load-context` accept an optional `executionTargetId` so context assembly can
  resolve project resource paths for that target. `projectResources` entries are
  `{ resourceKey, label, isPrimary, isCurrent, path, state }`: `path` is absolute on the
  session's execution target when known and null when the target is unknown or has no row
  for that logical resource; `state` mirrors the latest target resource observation for
  that row, or `unknown`.
- **Update.** `update` phases are `draft`, `execute`, `review`, `deliver`, `complete`,
  `blocked`, and `cancelled` (`UPDATE_PHASES`); its event types are `update`,
  `user_follow_up`, `alert`, `discussion_summary`, and `decision` (`UPDATE_EVENT_TYPES`).
- **Changed-file tracking.** Changed-file capture is mechanical, not agent-enumerated.
  Connector callbacks append bounded metadata to an owner-only objective/session ledger;
  `update`, `changes`, and `deliver` drain it through `sync-changes`. A native edit path
  records `declared_edit` (Native) evidence only when the connector codec decodes a
  successful outcome; failed, blocked, and cancelled calls add no path, and unknown and
  partial outcomes record `outcome_unavailable` / `outcome_partial`. Shell callbacks record
  `shell_activity_unverified` and other pathless callbacks `direct_path_unavailable`;
  neither claims a path. No worktree-wide VCS delta is used as attribution. Paths an agent
  declares (shell, script, and generator outputs, deletes, and both rename endpoints that
  capture missed) are recorded as `agent_declared` (Declared) before the lifecycle request
  and never downgrade native evidence. Ledger insertion rejects absolute paths outside the
  checkout, parent traversal, symlink escapes, ignored and Overlord-managed paths, and
  oversized input; only normalized workspace-relative paths, source, observation time,
  bounded hook health, and session capture binding/callback state reach the backend.
  Changed files are upserted by objective, resolved resource, and normalized path across
  sessions; repeated observation refreshes the last observed time. File evidence enters
  through the ledger and declared paths. Event and delivery JSON metadata cannot create
  file evidence. Missing paths or capture gaps produce bounded warnings and never reject
  the lifecycle transition.
  CLI `attach` sends `--capture-binding bound` only when `OVERLORD_OBJECTIVE_ID` names the
  attached objective and `unbound` when it is absent (any caller-supplied value is
  replaced). The CLI-local `ovld protocol changes --objective-id …` returns
  `LocalObjectiveChangesDto` (scope `local_objective_sessions`, this directory's ledgers,
  synced and pending rows, 200-row cap, `coverage: unavailable` when no local session
  matches) and is never sent to the backend: it drains, snapshots, then finalizes, and
  prints exactly `LocalObjectiveChangesDto`; a foreign mission/objective pair or a
  `--session-key` that is not a local session of the objective is rejected.
- **Rare-case instructions.** A rule the agent needs only when a case occurs arrives in
  the response that reports the case, not in `agentInstructions`. The changes reads add
  `instruction` (how to declare missed paths) only when a capture warning needs action:
  `objective-changes` words it by an optional `--connection-method cli|mcp` (default
  `cli`; MCP servers send `mcp`), and the CLI-local `changes` read uses CLI wording.
  `deliver` returns `instruction` with the post-delivery rule worded by the session's
  connection method (CLI: `resume-follow-up` with the delivered ids; MCP: ask the user to
  start follow-up work); when the delivery's mission summary was withheld or omitted it
  leads with the `publish-delivery-summary` step in the same wording.
  A refused attach pinned to a completed objective and an `invalid_session` refusal for its
  delivered key give the same recovery guidance. A protocol session refusal is
  distinct from rejection of the CLI's login credentials.
  `mission_summary_withheld`, `mission_summary_item_skipped` and the publication errors
  state their own next step. `agentInstructions` keeps one pointer per rule.
- **Delivery.** A summary is the only required delivery content; delivery-report
  evidence and artifacts are optional annotations. The CLI drains objective-ledger
  evidence before delivery; sync warnings, unavailable hooks, and missing paths never
  reject delivery. Each deferred-work item `{ title, change, location, doneWhen }` is
  bounded to 80, 400, 200, and 200 characters respectively (`DEFERRED_WORK_LIMITS`), and
  all four fields are required. The protocol stores a deterministic presentation
  immediately; delivery does not wait for an AI provider.
- **Record-work.** `record-work` records work already completed without an attached
  session: it creates a mission directly in review with a completed objective, stores a
  delivery summary, artifacts and the delivery report if provided, records a
  `changed_files` row with `agent_declared` provenance and no resource for every explicit
  `declaredPaths` entry, stores delivery and changed-file records without an
  `agent_sessions` row (session attribution is null), and enqueues the standard delivery
  presentation compose job exactly as a normal `deliver` does (never a mission narrative
  job). It accepts the whole submission as a
  single `--payload-json` / `--payload-file` envelope
  (`{ objective, summary, title, declaredPaths, artifacts, deliveryReport, missionSummary,
  operationId }`), with explicit flags overriding envelope fields. Mission, objective,
  source report and finalization receipt commit in one transaction (ADR 0075).
- **Mission summary (ADR 0060, ADR 0076).** `attach` and `resume-follow-up` return a
  top-level `missionSummary` editing baseline for summary-enabled missions:
  `contentRevision`, `evidenceRevision`, the `narrative` freshness envelope, the current
  `headline` and `summary`, `author` (`agent`, `gemini`, `deterministic`, or null when no
  prose exists), up to 60 `openItems` (`id`, `kind`, objective display id, `text`,
  `blocking` for human actions), `totalOpenItems` and `truncated`. Blocking human actions
  precede other items; within each group newest delivery then report order applies.
  `load-context` and `connect` never carry it, and the seen marker stays operator-only.
  `deliver` and `record-work` accept an optional
  `missionSummary { baseContentRevision, baseEvidenceRevision, headline, summary,
  closeItems }` in the payload envelope or through `--mission-summary-file`; headline and
  summary travel together, and `closeItems` may travel alone. Input is validated before
  any write (400 `invalid_input`); on `deliver`, prose requires `baseContentRevision`.
  Close entries close open same-project items under ADR 0079 target authorization, with agent provenance
  and a required reason; other ids produce bounded warnings and never reject the
  delivery. Style issues come back as advisory warnings.
- **Agent-only narrative (ADR 0076).** Only agents with execution context write mission
  headline and summary; no model or deterministic composer exists, and nothing repairs
  missing prose. `mission_summaries.evidence_revision` is the narrative basis: it advances
  under the mission lock on every accepted delivery (and record-work), explicit
  `resume-follow-up`, objective reopen, and source-delivery deletion. Progress,
  heartbeats, questions, item closes or restores, and presentation rewrites never move it
  and grant no publication authority. Every accepted delivery of a summary-eligible
  mission creates one publication opportunity (`delivery_summary_publications`) bound to
  the new evidence revision, its originating member and, for `deliver`, its session; it
  supersedes older outstanding opportunities of the mission. Inline prose publishes only
  when both bases equal the pre-delivery state under the mission and summary locks.
  Otherwise (stale content, stale evidence, no evidence base from an older client, or no
  prose) the delivery and valid closes are accepted, existing text stays, and the
  opportunity remains outstanding; `missionSummary.publication { id, available,
  withheldReason }`, a fresh `baseline` and the instruction say how to publish. 409
  `mission_summary_conflict` never rejects a delivery. `record-work` keeps its new-mission
  exception: its prose publishes at creation without a base, and without prose it gets a
  sessionless opportunity bound to its originating member.
- **Delivery summary publication (ADR 0076).** `delivery-summary-context` reads one
  opportunity (`publication { available, state, supersededReason, … }`, a fresh baseline
  and an instruction); `publish-delivery-summary` publishes one reconciled narrative with
  a required caller-retained operation id and both bases. Authority is live
  authentication, current membership and project scope, `event:create`, the same
  originating member and, for a session-bound opportunity, the original session key of
  the session that delivered; that delivered, ended session is accepted for these two
  commands only (an ended undelivered or deleted session is invalid), and no other
  ended-session update, close or edit authority follows. One successful publication per
  opportunity: the same operation id and content replays (`replayed: true`); anything else
  after success is 409 `mission_summary_already_published`. Stale bases are 409
  `mission_summary_conflict` with the current baseline and consume nothing; a superseded
  opportunity is 409 `mission_summary_publication_superseded`; unknown, foreign or
  out-of-scope ids are 404 `mission_summary_publication_not_found`. There is no deadline,
  timer, expiry job or attempt limit: an opportunity valid after a month can publish after
  a month with fresh bases and current authority. Agents retry a conflict once and then
  report that the summary is not updated; they never deliver again or resume follow-up
  only to provide prose. Older clients that ignore these fields still deliver; their
  mission prose stays absent or outdated until an agent publishes.

## Interaction Surfaces

### Agent → Protocol (Primary Mission Surface)

- **Transport**: Subprocess CLI invocation of `ovld protocol <command>`
- **Authentication**: Session key passed as flag or environment variable
- **Required sequence**: `attach → (update|heartbeat)* → (ask|deliver)`
- **Response format**: JSON on stdout; non-zero exit on error
- **Attachment download**: when the current objective has attachments, attach and resume-follow-up `agentInstructions` add an Attachments section. In CLI wording it gives each attachment's `ovld protocol attachment-download-url --mission-id <id> --objective-id <id> --attachment-id <id> --output <path>` command and the `attachment-list` command for other objectives; in MCP wording it states that no Overlord MCP tool downloads them. The launch prompt does not list attachments: it carries only the mission and objective ids, the instruction not to load the Overlord skill, the execution directive and the attach command. The optional CLI-only `--output` flag downloads the attachment through the CLI's authenticated backend client and writes it to a new local file; it never exposes the user's token to the agent or places it in a URL. Without `--output` the URL response is unchanged; the URL alone is not a public link.
- **Advisory evidence recovery**: `sync-changes` also accepts an ended, delivered session for advisory evidence recovery. The caller still needs current workspace membership and event permission; mission, objective and resource remain pinned to that session. Deleted sessions and ended sessions without a delivery remain invalid. Recovery does not reopen the session or objective or rewrite the delivery summary or report.
- **Inbox capture**: `ovld protocol create --unassigned-to-project` (the `--inbox` alias is retired, ADR 0054) creates an account-owned unassigned capture. Protocol `create`, `prompt`, and `record-work` never infer a project from the current directory or other discovery: a normal mission/objective creation supplies an explicit `--project-id` (or MCP `projectId`), and only non-executing `create` may instead supply the explicit unassigned intent flag (MCP `overlord_create_mission` `unassignedToProject: true`; `overlord_create_inbox_item` is already explicit intent). `--project-id` cannot be combined with that flag. `prompt` and `record-work` cannot create inbox items, so they reject an omitted project reference.
- **Project references**: Protocol `--project-id` and MCP `projectId` accept a project UUID, slug, or name; names match case-insensitively across the caller's live memberships. Because slugs and names are unique per workspace rather than per organization, a reference matching in more than one workspace returns the structured `project_selection_required` result — `{ status, message, projectRef, projects[] }`, each project `{ id, name, slug, workspaceId, workspaceName, workspaceSlug }` — instead of a 409, and `--workspace-id` / `workspaceId` (id, slug, or name) narrows the retry.
- **Shell-special content**: Must use `--summary-file -` / `--payload-file -` with stdin heredoc
- **Delivery evidence**: `deliver` accepts an optional versioned `deliveryReport.agentReport` object. Its `humanActions`, `tradeoffsMade`, `knownRisks`, `deferredWork`, and `assumptions` fields are advisory agent evidence, normalized to empty arrays when absent. Malformed advisory items are discarded independently with bounded warnings; evidence, change tracking, and model availability never delay delivery. Human actions must exclude Git operations and routine review/testing; the protocol applies this exclusion before persistence. Each human action carries a required `action`, expected `reason` and `category`, optional `blocking`, and optional `command`, `verify`, and `link` (HTTP(S) URL or repository-relative path only) that are preserved verbatim through normalization and composition. A human action whose `blocking` is `true` is a required follow-up step (the delivered work does not function until a person completes it), not a question the agent asked; blocking questions remain exclusively `ask` mission events. Deferred work is optional follow-up beyond the current objective. The operator can promote a suggestion to the current mission or a new mission (ADR 0185). Agents write suggestions as `DeferredWorkInputV1` objects (`title`, `change`, `location`, `doneWhen`); a string item, an over-long or missing field, or an unknown key is rejected with `invalid_input`. Each stored item (`DeferredWorkV1`) is the input plus a stable delivery-local `id`: `deferred-work-<index>-<digest>`, where `index` is the zero-based position in the normalized agent report and `digest` is the first 16 hex characters of the SHA-256 of the UTF-8 JSON text of `[title, change, location, doneWhen]` with each field trimmed; `contract/delivery-report-v1-fixtures.json` pins the derivation. Nothing rewrites an item: `presentation.deferredWork` is the eligible subset of the agent objects, with their ids, after dropping items that restate planned sibling objectives, leftover current-objective work, or human follow-up. Known risks are likewise never rewritten: `presentation.knownRisks` is always `agentReport.knownRisks`, because a risk's mission-item identity is a digest of its text. Agent guidance for what belongs in `knownRisks` is forward-looking reporting guidance with one canonical text (`packages/contract/src/known-risk-guidance.ts`) that the MCP deliver tool description and `deliver --help` carry in full and the attach instructions carry in one line with a pointer to them: only credible, consequential regressions, data loss, security or authorization issues (including intentional access or identity changes that merit review) and realistic performance, capacity or cost regressions that could change whether the PM ships, narrows the rollout or prioritizes follow-up; an empty list is valid; routine verification gaps and rollout steps stay out unless they point to a specific, credible, consequential failure. It changes no schema, validation or stored report. The stored `deliveryReport.presentation` begins as an immediate deterministic fallback and is marked `pending` when a compose job is enqueued; a background worker may later replace only `presentation` with a Gemini-composed or `fallback` result, and in every outcome it appends the deterministic path-derived `deterministic_rule` actions (migrations, env examples, deployment configs, dependency manifests, CI workflow files) that the agent and model did not already cover; each carries the triggering path as `link` and `sourceRef` and a generic `verify` step. The original delivery summary remains immutable.

### Protocol → Database (Service Layer)

- **Transport**: Service layer function calls within ACID transactions
- **Rule**: No direct table writes from protocol handlers; use the service layer
- **Concurrency**: Optimistic compare-and-set via `revision`; zero-row update = `409` conflict
- **Change feed**: `entity_changes` appended in same transaction as domain mutation
- **Effect queue**: `enqueueWebhookEvent()` (`packages/core/service/webhook-events.ts`) appends matching `outbox_messages` rows in the same transaction as the domain mutation — a second shared-single-writer rule alongside `insertEntityChange`, called from both the protocol service core and the REST data layer so no origin path silently skips webhook delivery
- **Idempotency**: Protocol-scope idempotency keys in `idempotency_keys`
- **Execution-target provisioning**: Service functions reached from protocol lifecycle, discovery, observation, launch-settings writes, or any read may only _look up_ the acting machine's execution target; reads must tolerate `null` and writes that require one must fail with `no_execution_target_registered`. Creating a `local` `execution_targets` row is reserved for the two explicit declaration paths (`register-target` and eligible machine-local checkout linking), which are the only callers permitted to reach the declaration primitive
- **Leased-target lifecycle**: `execution_targets.lifecycle_kind = leased` is an explicit declaration-time policy for a disposable independent local target. A lease expiry only removes eligibility/reachability; it cannot itself delete links, preferences, access, or a target. Lease renewal and cleanup are compare-and-set service operations; cleanup is a durable backend worker which rechecks target revision/policy and active claims before using the normal deletion cascade.
- **Runner-instance registration**: `execution_target_runner_registrations` rows are written only by an authorized runner claim/heartbeat for an execution target that already exists, is `local`, is `active`, and is accessible to the authenticated member. Upserting a runner instance never creates, re-enables, or renames its target. Local target reachability is derived from these rows alone

### Connector → Protocol (Hook Surface)

- **Hooks**: harness-native lifecycle callbacks declared by the connector descriptor
- **Transport**: Shell scripts invoking `ovld protocol hook-event` for follow-up activity or the local-only `ovld protocol capture-change` command for file evidence, or harness `mcp_tool` hooks calling a connector-bundled **local** stdio MCP server whose hook tools forward the rebuilt native payload on stdin to the same `ovld` commands (ADR 0087). A hook tool holds no logic of its own: it gates, rebuilds the payload, spawns a fixed command, and answers with that command's `hookOutput` or decision as exactly one JSON object (`{}` at minimum). Each connector declares its per-hook failure policy
- **Native hook mode**: `ovld protocol hook-event --agent <key> --payload-file -` decodes the native payload with the connector codec and prints `hookOutput`, the exact harness answer. `--hook-type Stop` is read-only and returns `deliveryStatus { needed, reason }`; the reminder is answered at most once per protocol session and objective and never when `stop_hook_active` is set. It is also not answered while the payload reports a running background task (Claude `background_tasks`): the harness wakes the agent when that work ends, and the reminder belongs to the Stop that follows (ADR 0088). A prompt the harness writes itself (Claude `<task-notification>`) is not a user follow-up and records nothing. Neither is an Overlord inbox alert submitted to a Claude or Codex coordinator (Claude cloud, Latch): one definition in `packages/core/service/inbox-alert.ts` builds every alert text and matches only a whole prompt equal to one of them, so `hook-event` skips it as `harness_notification` while a person's prompt that merely starts like an alert is recorded (ADR 0191). The connector codec maps the native event to the canonical hook type, so Antigravity `PreInvocation` (`lastUserInput`) is a `UserPromptSubmit`; because it repeats before every model call, a prompt from such a per-invocation event is recorded only when it differs from the last one recorded for the conversation. The Stop answer is `{decision: "continue", reason}` for Antigravity and `{decision: "block", reason}` for Claude and Codex, and Antigravity `continuation_active` and `fullyIdle: false` skip it like `stop_hook_active` and running background tasks. `--hook-output` prints only the `hookOutput` object, for a shell hook that passes it through (ADR 0090). `--hook-type Interrupt` (Claude Code 2.1.335+) records who stopped the turn as one `alert` mission event for the open session located by its key, idempotent per session and native `prompt_id`; it keeps the native `source`, `reason` and `via` tokens and classifies `by` as `person`, `session`, `system` or `unknown`, never inferring a requester. A plugin stop and every stop made through Latch report `system` in the raw hook. It changes no objective, session or delivery state, and a Stop while that alert is the session's latest event is not reminded. Its answer is always `{}` (ADR 0192). Claude-only, native mode only: `--hook-type PostToolUse` binds a subagent (non-empty `agent_id`, hooks carry the parent's `session_id`) to the inline execution request it attached to, confirmed by the MCP attach response naming the same request or by the receipt that `attach --execution-request-id` writes, and posts nothing; `--hook-type SubagentStop` then reads the Stop delivery status for the bound session key and, while it is needed, answers `{decision: "block", reason}` once per session, agent and request. Every other subagent, `stop_hook_active`, a delivered request and every failure answer `{}`, and the parent's launch binding or native-session index never stands in for a subagent (ADR 0193, amending ADR 0088)
- **Hook binding**: the launch environment names the mission and objective. Otherwise the **native-session index** (`<global data dir>/native-session-index/<sha256(agent \0 native session id)>`, owner-only, holding working directory, mission and objective, no secret), written by `attach`, `connect` and `resume-follow-up` when the harness exports its session id (`CLAUDE_CODE_SESSION_ID`; for Codex, when no Claude id is exported, `CODEX_SESSION_ID` or else `CODEX_THREAD_ID`, ADR 0093) or `--agent` and `--external-session-id` are given, and by the `codex-app-server` sidecar for its thread while it runs, and removed at delivery, may locate a binding for follow-up and Stop hooks. The protocol session key still comes only from the owner-only session-key cache. The index never feeds file capture, and the working directory never selects a binding. The launch environment binds only the session Overlord launched: a hooks server that detects a nested harness session (a session started from a tool of another session, which inherits its environment; Claude: an inherited `CLAUDE_PID` that is not the server's parent) uses no launch binding for follow-up or Stop hooks, and may still bind through the index under the nested session's own native id. File capture keeps the launch objective, because the nested session edits the same checkout for it (ADR 0088). Subagent and fork hooks carry the parent's native session id and bind to the parent's session
- **Rule**: Hook scripts must not write to the database directly; use protocol commands only
- **Scope**: file capture requires an explicit objective identity and its attached protocol session. The working directory is only the normalization root and never selects an objective. An unbound callback performs no attribution.
- **Direct edit capture**: a post-tool callback must pass its connector key, and may append `declared_edit` evidence (source only; quality is retired in version 165) only when that connector's compiled codec normalizes the event as `file.edited` with an exact path. The CLI bounds the normalized workspace-relative path and applies `.overlordignore` before writing the owner-only objective/session ledger. Generic path-key parsing is forbidden; known read-only callbacks are silent, while mutation-capable, shell, unmapped, and no-path callbacks record bounded unavailable health and claim no path.
- **Mutation-window foundation (retired in version 165)**: the paired-window
  vocabulary (`window_observed`, quality, overlap, tool windows) has no writer and
  is removed from the wire and storage. `mutationHooks` classifications remain
  connector descriptor metadata only; no connector runs a worktree-wide delta or
  synthesizes attribution. A `paired` claim proves matching native session, call,
  workspace-root, tool, outcome, and direct-path fields in recorded pre/post payloads;
  `post-only` proves only completion-side evidence; `unsupported` records why no usable
  pair is evidenced. The descriptor generator executes these fixtures and rejects a
  classification that lacks the required proof.
- **Privacy boundary**: native payloads, file contents, diffs, raw commands,
  transcript content or paths, environment values, fingerprints, and absolute
  host paths never cross this adapter surface.
- **Follow-up capture**: `UserPromptSubmit` records `user_follow_up` activity even when the original delivery ended the session; it must not reopen implementation work by itself

### Connector → CLI Agent Session Runtime → REST (Agent Session Surface)

The Connector → Protocol hook surface above carries **mission lifecycle** activity. This is a
separate, narrower surface for **session interaction** — observing what an agent is doing,
and answering a decision it is blocked on.

- **Transport**: the CLI control-plane sidecar reads native harness frames, reduces them on the
  machine and calls `/api/agent-session-channels/v1/*`. Callback and extension integrations
  use the Protocol hook surface for mission lifecycle and local change capture.
- **Authentication**: the CLI presents a channel-scoped, hash-stored
  `OVERLORD_SESSION_CHANNEL_TOKEN` bound to exactly one session channel — never the user's
  broad `USER_TOKEN`. A channel credential can affect only its own channel; it cannot read
  mission context, cannot resolve a human decision, and is rejected on human routes. A normal
  user or session token is rejected on the adapter route family. Credentials travel only through
  environment, stdin, or an authorization header — never argv, URLs, descriptor files, events,
  diagnostics, or crash text
- **Binding authority**: a native session id is a **correlation alias only**. Authorization and
  mission scope come from the verified channel/session credential. The working directory may
  help _locate_ an existing local binding but never creates one and never authorizes an event,
  because cwd answers "which project is this?" and every decision here is session-scoped
- **Scope gate ordering**: scope resolution runs before logging, interpreter spawn, filesystem
  write, or network access. The only permitted pre-gate operation is a bounded stdin read plus a
  native-id/channel lookup in already-known local state. An unbound session produces no request,
  no event, no database row, and no observable delay. A harness-started, connector-bundled local
  hooks server process may run in an unbound session only if it does no I/O, logging, spawn or
  network call before its per-call gate (ADR 0087)
- **One surface per session**: a harness process that a control-plane supervisor drives (the
  `codex-app-server` sidecar's private `codex app-server`) is started with an allowlisted
  environment that carries no user token, channel credential, mission or objective scope, plus
  `OVERLORD_CONTROL_PLANE_SURFACE=<adapter key>`. Every Overlord callback hook exits 0 before
  reading stdin, writing or spawning when that marker is set, so a harness the supervisor
  observes and answers for is never also captured or decided through hooks (ADR 0091)
- **Control-plane answers**: a control-plane supervisor answers a harness approval only with a
  decision the harness offered for that request, never a standing grant, and closes its request
  as resolved elsewhere when the harness reports that another client answered first. When the
  channel stops honoring its credential, or the supervisor is signalled, it interrupts the
  harness's running turn before it lets go of the session (ADR 0091). It also stops when the
  channel heartbeat reports its objective `complete` or `deleted`, or its session `delivered` and
  its thread idle for 15 minutes (ADR 0092)
- **Control-plane launch**: a Codex objective launched in app-server mode (`harnessMode =
  appServer`, `OVERLORD_CODEX_APP_SERVER=1`, or that project launch env var) mints a
  `launch_kind = 'control_plane'` channel before the agent starts, stages its credential in the
  owner-only cache, starts the supervisor detached, and attaches any terminal with
  `ovld agent-session attach`; protocol attach inside the thread binds the channel by objective.
  Every other launch mints no channel. A launch that cannot use the mode falls back to the
  terminal launch with a warning (ADR 0092)
- **Optional Latch host (ADR 0182)**: with `OVERLORD_CODEX_HOST=latch` on an
  app-server launch, Latch runs the private server and relays the channel client's
  WebSocket traffic. The same environment restrictions, heartbeat, history and
  ADR 0094 answer rules apply. Host failure MUST NOT switch to terminal delivery.
- **Failure rule**: the harness retains authority on timeout, backend error, missing binding,
  auth failure or malformed response. No failure may manufacture an approval or retry with a
  broader credential.
- **Payload reduction happens on the machine, before transmission.** Raw native payloads are
  never persisted: no transcripts or transcript paths, no raw tool input or output, no file
  contents, no environment variables. What is persisted is the native session id, a normalized
  tool name, a bounded redacted summary derived by a deterministic formatter, option ids and
  labels, timestamps, and resolver attribution. Follow-up prompt text is the one deliberate
  exception, persisted in full for bound sessions because the activity feed exists to show it
- **Capability gating**: what a surface may offer for a session is the effective capability
  snapshot on the live channel — never the static catalog, and never the agent identifier.
  Installed harness version, connector drift, project policy, and runtime probes may all
  downgrade a session below its catalog maximum
- **Human surfaces are a separate auth family.** Listing and answering use ordinary
  authenticated session/token auth plus resource-derived RBAC. A channel credential can never
  present itself as a human actor, and a human credential can never impersonate an adapter
- **Answerable questions and answer delivery**: `ovld protocol ask` creates an answerable
  `agent_requests` row for the attached session, opening the session's correlation-only channel
  when it has none (ADR 0065; a session whose channel already ended gets no row), links its id from the
  `ask` event payload, and supports bounded structured options plus an explicit no-free-text
  choice mode. `AgentRequestDto.delivery` is the sole answerability projection: `latch` when
  a live Latch provider session on a reachable target can receive the answer, otherwise
  `read_only` with one of `no_latch_session`, `latch_session_exited`, `target_offline`, or
  `request_closed` (a control-plane request projects as described in the next rule); it also
  projects the application state and observation time. Outside control-plane channels, human
  `POST /api/agent-requests/:id/resolve` is available only for `question` and `choice`,
  retains revision CAS and native permission/retry retirement, validates text/options
  against the request, and fails `409 request_not_deliverable` unless delivery mode is
  `latch`. Resolving a deliverable question records an `answer` mission event, returns its
  agent session to `execute`, clears the blocking-question seen marker, enqueues
  `mission.unblocked`, marks delivery `emitted`, and uses `sendLatchMessage` on the resolved
  target. Answer delivery queues it with `operationId = agent_requests.id` for the first attempt
  and `<id>.<attempt>` for a redelivery, which is both Latch's idempotency key and the row a
  completion post-hook records against (`accepted → applied`, `refused → not_applied`,
  `ambiguous → unknown`). Recording an answer and delivering it are separate facts (ADR 0065):
  `resolved: true` means recorded, and `delivery.stage` (`recorded`, `queued`, `dispatched`,
  `confirmed`, `unconfirmed`, `failed`) with `attempt`, `failureCode`, `failureMessage`,
  `canRedeliver`, `confirmationRequired` and `sessionState` reports the rest. Resolve waits at
  most about 25 seconds: a job no runner has claimed is then withdrawn and is `failed`
  (`not_dispatched`), a job a runner holds stays `dispatched` and its outcome arrives as an
  `agent_request` entity change (`changedFields: ['application_state']`, `revision` unchanged).
  Answer delivery passes a `waitForIdleMs` of about 10 seconds, inside that wait, so one busy
  session cannot hold the runner until other queued answers are withdrawn; a session still busy
  after it is `failed` (`latch_refused`).
  A claimed job that expires without a report is `unconfirmed`, never `failed`. Every delivery
  carries a five-minute deadline. `POST /api/agent-requests/:id/redeliver` (`session:attach`)
  starts another attempt for the recorded answer under an `expectedAttempt` compare-and-set: after
  `failed` always, after `unconfirmed` only with `confirmUnconfirmed: true`, and then only after
  the runner has asked Latch for the earlier attempt's receipt. Overlord never resends on its
  own. A session last observed `exited` never receives an answer; a `lost` session on a reachable
  target is attempted and Latch's reply decides. Feed question items additively expose `agentRequestId` and delivery mode; an
  ask with a later matching answer is no longer unseen.
  A person may dismiss an open request's notification with
  `POST /api/agent-requests/:id/dismissal` and restore it with `DELETE` on the same path
  (`session:read`, ADR 0063). Dismissal is per workspace member, bound to the request
  revision, and exposed as additive `dismissed`/`dismissedAt` on human reads; it never
  changes the request, its delivery, the blocking-question seen marker, or answerability.
- **Answering control-plane requests (ADR 0094)**: a request on a `launch_kind = 'control_plane'` channel
  projects `delivery.mode = 'control_plane'` while it is open and the channel is live
  (`preparing`, `online`, `degraded`), otherwise `read_only` with `request_closed` or
  `channel_ended`. Its `question`, `choice` and `permission` requests are answered through
  `POST /api/agent-requests/:id/resolve` with no Latch delivery: the supervisor that holds the
  card's waiter lease reads the resolution through its channel credential and answers the
  harness, and `delivery.stage` stays `recorded` until it records the request's application
  (then `confirmed` for `emitted` or `applied`, `failed` for `not_applied`, `unconfirmed` for
  `unknown`). A `permission` request is answerable only by the member who created the channel
  (`agent_session_channels.created_by_workspace_user_id`, the launching member): anyone else sees
  `read_only` with `not_session_owner` and resolve answers `403 not_session_owner`. It is
  answered only with exactly `{ optionId }` or `{ decision }` naming one of its own options (stored
  as `{ optionId }`), never with text or extra fields (`400 invalid_resolution`). An ended channel answers `409 request_not_deliverable`, and
  `/redeliver` refuses every control-plane request (`409`).

### Replay-safe finalization (ADR 0075)

`deliver` and `record-work` are finalizations: each acceptance commits, in the same
transaction as its delivery, an immutable `delivery_finalizations` receipt holding the
canonical digest of the validated semantic request and the accepted result. Receipts live
as long as their delivery; they are not request-cache entries and nothing expires them.

- **Operation id.** Both accept an optional caller-retained `operationId` (`--operation-id`
  or the envelope field; 8-128 characters of letters, digits, `.`, `_`, `:` or `-`). It is
  a non-secret reference scoped to the workspace member and operation kind, never a
  credential, and never stored in the delivery payload.
- **Digest.** The digest covers the validated semantic input: resolved scope ids, summary,
  artifacts, normalized declared paths, payload (delivery report), verification and
  follow-up text, mission summary input and, for record-work, objective, title and
  assignee. It excludes session keys and other secrets, capture diagnostics, timestamps
  and server-derived presentation. Object keys are sorted; array order is preserved.
- **Replay.** With an operation id, the service first resolves the caller's current
  membership, permission and project scope, then looks up the caller's receipt before
  requiring a live session. The same id and digest returns the stored result with
  `replayed: true` and writes nothing, also after the session ended or the objective
  completed. The same id with a different digest, mission or session answers 409
  `delivery_operation_conflict`. Revoked access, a project moved out of a token's scope or
  a deleted mission makes the replay fail like any other request; a stolen id grants nothing.
- **One finalization per session.** Under the mission lock the service rechecks scope,
  the operation receipt and the session's live, undelivered state. A session that already
  delivered answers 409 `delivery_already_accepted` with `details.deliveryId`, whether or
  not the request had an operation id and whether or not the historical delivery has a
  receipt (receipts are not backfilled). A unique index on the receipt's session is the
  storage backstop.
- **Record-work.** Before a mission exists there is nothing to lock: concurrent requests
  with the same operation id serialize on the receipt's unique index; the loser's whole
  creation (mission, objective, delivery, items) rolls back and it answers from the
  winner's receipt. Without an operation id each call creates new work: the server cannot
  tell a retry from intentionally separate identical work and never deduplicates by text.
- **Durable side effects.** Run Queue dispatch, the next-draft `awaiting_approval` event,
  the awaiting-review notification and its dispatch job, webhooks, live-activity refresh
  and the delivery-presentation compose job are written in the finalization transaction,
  each deduplicated by the accepted delivery because a replay writes nothing. A failure
  after commit cannot turn an acceptance into an apparent rejection. Queue selection and the
  rule that other active objectives keep the mission executing are unchanged.
- **Receipt read.** `delivery-receipt` (`--delivery-id` or `--operation-id` with optional
  `--operation-kind deliver|record_work`) returns `{ receipt }` to the member who
  finalized, in current scope, after session end; anything else is 404
  `delivery_receipt_not_found`. A not-found read does not prove that a concurrent attempt
  cannot commit: retry the same operation id. MCP exposes `overlord_delivery_receipt`.

**Client retry identity.** The logical attempt, not the request text, owns the id:

- The CLI persists an owner-only attempt record (operation id, kind, semantic request
  digest and addressed scope; no raw body, no session key, no token) under the Overlord
  home before sending. Re-running the same command after a timeout or restart reuses the
  pending attempt's id. `--retry-operation <id>` resumes a named attempt and refuses a
  different request body; `--new-operation` starts a new attempt, which is how
  intentionally identical `record-work` is recorded twice. An identical `record-work`
  whose attempt was already accepted is refused locally unless one of those flags says
  which is meant. `--operation-id <id>` uses a caller-retained id directly. If the attempt
  cannot be persisted, `record-work` requires an explicit `--operation-id` for the strong
  guarantee and `deliver` proceeds with a warning (the one-finalization-per-session rule
  still prevents a second delivery). The CLI never mints a new id for a retry.
- MCP `overlord_deliver_session` and `overlord_record_work` take `operationId` in typed
  input. The caller chooses it before the first invocation and reuses it on every retry
  of that attempt. An id generated inside a tool handler per invocation gives no retry
  guarantee, so the tools never generate one.
- Later narrow publication operations (planned narrative publication) follow the same
  convention: a caller-retained operation id per logical attempt, persisted before
  sending by the CLI, reused on retry, and replayed from a durable receipt.

### Durable draft report evidence (ADR 0078)

An executing agent may record provisional report evidence while it works and seal it
once at delivery. Drafts are opt-in: sessions that never write one keep the full-report
`deliver` behavior and need no extra call.

- **Ownership.** Each protocol session owns at most one draft
  (`delivery_report_drafts`), created by its first batch. Only the live, undelivered
  session, called by the workspace member who owns it, may write it (otherwise 403
  `report_draft_forbidden`). Distinct objectives and sessions have separate drafts; a
  follow-up session starts a fresh draft.
- **Batches.** `update` accepts `reportDraft { operationId, expectedRevision,
  operations }` (`--report-draft-json`, `--report-draft-file` or the `reportDraft` field
  of `--payload-json`; never stored in the event payload). `--summary` is optional with a
  batch. `operationId` (8-128 characters as for finalization) is the caller-retained batch
  identity, separate from entry ids: the caller chooses it before sending and reuses it for
  every retry of the batch; neither the CLI nor an MCP handler mints one.
  `expectedRevision` is the draft revision the batch was prepared against (0 before the
  first batch). `operations` holds 1-50 operations, at most one per entry:
  `upsert { entryId, kind, content }`, `withdraw { entryId, reason <= 280 }` or
  `import { sourceDraftId, sourceEntryId, entryId? }`. Entry ids are stable client ids
  (1-100 characters, letters, digits, `.`, `_`, `:`, `-`); an entry's kind never changes.
  Kinds are the closed set `human_action`, `tradeoff`, `known_risk`, `deferred_work`,
  `assumption`; content reuses the delivery-report input schemas and bounds, with
  `{ text }` for risks and assumptions. Unknown fields, kinds or values answer 400
  `invalid_input` before any read or write.
- **Suggestion guidance.** `packages/contract/src/deferred-work-guidance.ts` defines
  the agent-facing rule and example for a draft `deferred_work` entry and direct delivery
  `deferredWork`. MCP update and deliver metadata and Protocol CLI update and deliver
  help expose that guidance. Attach carries a short optional cue and pointers to those
  authoring surfaces. The existing `change` field should explain the observed problem,
  its consequence or why it matters, and the specific change. An imperative `title`,
  precise `location`, and observable `doneWhen` complete the brief. Work required to
  finish the current objective, work already planned, and human rollout steps are
  excluded by the authoring guidance. Validation and eligibility rules remain as above.
- **Atomicity and replay.** Under the mission lock, a batch applies all of its operations
  or none, increments the draft revision once, and writes in the same transaction an
  immutable `delivery_report_draft_batches` receipt (operation id, canonical digest of the
  batch's semantic request, result revision, attributable event id) and one ordinary
  `update` mission event whose payload carries only bounded batch metadata
  (`reportDraft { draftId, operationId, revision, upserted, withdrawn, imported }`), never
  entry text. Before the revision check and before requiring a live session, the service
  looks up the receipt: the same id and digest returns the original `eventId` and
  `reportDraft { revision, replayed: true, currentRevision }` without writing, so a lost
  response followed by later batches never overwrites them or duplicates the event; the
  same id with a different request answers 409 `report_draft_operation_conflict`. A replay
  after sealing or session end is a currently authorized receipt read and never regains
  update authority. A stale `expectedRevision` applies nothing and answers 409
  `report_draft_conflict` with `details { currentRevision, draft }`.
- **Bounds.** At most 12 active entries per kind; withdrawn entries stay readable as audit
  data and do not count. A draft retains at most 1,000 accepted batches and 1,000 distinct
  entry ids; beyond either bound new writes answer 409 `report_draft_limit_exceeded` while
  receipt replays, reads and finalization still work. Nothing is pruned, so every accepted
  batch replays for the life of the draft.
- **Inspection.** `report-draft` (`--session-key`, mission or objective scope, optional
  `--draft-id`, `--include-withdrawn`; `mission:read`) returns `{ draft, revision,
  inspection, abandoned, limits }`. For the caller's own open draft, `inspection` is the
  normalized, eligibility-filtered report `deliver` would seal now, each active entry's V1
  reference and any exclusion warnings (Git or routine-QA human actions, deferred work kept
  out of operator-facing suggestions). It works after session end. `--draft-id` reads an abandoned
  (session ended unsealed) or sealed draft of the same objective; another live session's
  open draft is 404 `report_draft_not_found`. MCP exposes `overlord_report_draft`.
- **Attach.** `attach` and `resume-follow-up` add an optional compact `reportDraft
  { current, abandoned }` baseline: the attaching execution's own open draft (revision,
  active and withdrawn counts) on re-attach of the same session, and up to five abandoned
  drafts of the objective. A replacement execution may import selected abandoned entries
  explicitly with `import`; it never inherits the old session's write rights and never
  seals the old draft.
- **Seal.** `deliver` takes `reportDraft { expectedRevision, operations? }`
  (`--report-draft-json|file`, the payload field, or `--expected-draft-revision <n>`). When
  the session has a draft, a missing or stale revision answers 409 `report_draft_conflict`
  before any write, so a resumed older client cannot silently ignore recorded evidence.
  Inside the finalization transaction the service applies the final operations, then
  builds the authored V1 report from the active entries in position order followed by
  `deliveryReport` items whose canonical kind and content match no active entry. Entries
  are amended or removed only through their ids, never by omission. More than 12 items of a
  kind answers 409 `report_draft_limit_exceeded`; nothing is truncated or chosen by a
  model. Normalization and eligibility are the ones shared with record-work and non-draft
  deliveries; V1 item ids and digests follow the existing position rules. Acceptance
  records each active entry's V1 reference (`sealedRef`), seals the draft and links the
  delivery; the response adds `reportDraft { draftId, revision, sealed, activeEntries,
  refs }`. A failed delivery leaves the draft open; a replayed delivery returns the
  original sealed result and cannot reseal or change it. Sealed drafts, their entries and
  batch receipts are immutable in both database editions.
- **No live meaning.** Draft entries are not `mission_items`, not delivery-local item refs,
  not human obligations and not composer input. They cannot close or supersede anything,
  never change seen state and never complete an objective. Only the accepted delivery's
  report creates items, and the existing reconciliation and supersede services own them.
  `record-work` stays sessionless and rejects `reportDraft` with 400 `invalid_input`.
- **Operator projection.** `GET /api/objectives/{id}/report-drafts` (`mission:read`)
  returns the objective's newest 20 drafts with active and withdrawn entries, read-only.
  Draft writes and seals append `delivery_report_draft` entity changes scoped to the
  objective.

### Agent mission item inspection and closure (ADR 0073)

`mission-items` and `close-items` require an attached live session key matching the
mission. Mission resolution enforces workspace and project scope. Reads require
`mission:read`; closure requires `event:create`. No new token scopes are granted.
Both accept `--mission-id` or an objective display id through `--objective-id`.

- `mission-items --limit 60 --offset 0` reads open items, including untrimmed text,
  full `detail` (suggestion `change`, `location`, `doneWhen`; action `command`, `verify`),
  source objective/delivery ids and resolution metadata. Returns `{ missionId, items,
  total, limit, offset, truncated, nextOffset }`; total counts all matching live-delivery
  open items. Limit is an integer 1..200, default 60; offset is a nonnegative integer,
  default 0. Ordering matches the baseline. Follow nextOffset until null. Paging is a
  live read: restart at zero after concurrent changes and finish inspection before closing.
- `close-items --close-items-json <array>` or `--close-items-file <path|->` accepts
  1..50 delivery close entries (`id`, `status: done|dismissed`, required reason <=280).
  Validation and skipped-entry warnings are identical to delivery; repeated calls support
  larger batches. Returns the delivery mission-summary write result, without prose or a
  lifecycle transition. Attribution is agent plus the attached objective; delivery id is
  null because no delivery is created. Each changed item emits the usual entity change.
  Ended or delivered sessions must resume follow-up before closing.

MCP exposes `overlord_mission_items` (`missionId` or `objectiveId`, `sessionKey`,
`limit`, `offset`) and `overlord_close_items` (same scope and key, `closeItems`).
Attach instructions name the read and closure by the caller's connection method.


### Cross-mission item decisions (ADR 0079)

The existing standalone close-items command and delivery/record-work
`missionSummary.closeItems` accept items of any live mission in the source project.
Entries remain `{ id, status: done|dismissed, reason }`, 1..50 per standalone call,
reason required and at most 280 characters. Invalid input is 400 `invalid_input`
before writes. Prose and its content/evidence bases concern the source mission only.
Publication accepts no closeItems.

Own entries retain their current rights. Foreign entries require mission:update
intersected with token consent; denial yields `forbidden` for those entries while own
closes and delivery proceed. Workspace/project/token-scope violations, unknown ids
and deleted sources are `not_found`. The old `other_mission` agent skip is removed.
Agents remain open-only: closed or superseded items yield `not_open` or `superseded`.
Foreign person-restored rows yield `restored_by_person`. Repeated ids yield `duplicate`.
Skipped warnings retain code `mission_summary_item_skipped` and itemId/message, adding
`problem` and, for scoped closed/restored rows, `currentStatus` and `resolvedBy`.

Results keep closedItemIds and warnings and add
`targets: [{ missionDisplayId, closed }]`, successfully closed foreign entries grouped
and sorted by mission display id. Every close records resolving mission, objective,
session when attached, and delivery when available. Standalone decisions get their
first accepted delivery link once; sessionless record-work uses its new delivery id.
Resolver reads and delivery `closedElsewhere` follow the live data projection rules
in data/README.md and OpenAPI; accepted reports and receipts stay immutable.

No item action changes the target's narrative/publication state or schedules narrative
work. Stale/missing/absent prose still accepts valid closes (ADR 0076); draft CAS and
validation failure still roll back unaccepted work (ADR 0078). Retry uncertain delivery
with the same operation id/body for the original receipt without repeat writes. Accepted
withheld prose uses fresh publication bases and its own retained publication operation
id, containing prose only. Lock order and changed-set retry are in architecture.md.

### Project item discovery (ADR 0081)

`project-items` / MCP `overlord_project_items` requires `mission:read` and a live,
undelivered attached session matching the addressed mission and optional objective.
The `project_automation` preset is denied; ADR 0076 grants no discovery authority.
Only accepted live open items in that workspace and project qualify. Draft report
observations never enter results or counts. Own-mission rows are excluded unless
`--include-own-mission` is set.

`--kind` is comma-separated (`risk,human_action,suggestion`). `--query` is a
case-insensitive substring of text and suggestion change/location/doneWhen, at
most 200 characters, never an id lookup. `--path` is comma-separated repo-relative
ranking evidence (max 200 paths, 1000 characters each), added to the objective's
live ledger. Paths reject absolute paths and dot traversal; they do not filter
out unmatched rows. Limit is 1..100 (default 20), offset non-negative (default 0).

The version-1 response and scan/paging bounds are specified in
`protocol-commands.yaml`; `total` counts filtered rows within the newest 2,000-row
scan, and `scanTruncated` signals more eligible rows outside it. `ledger.paths`
is the number of loaded ledger rows (bounded by objective-changes);
`ledger.captureGap` is true for capture warnings or a truncated ledger.
Restart pagination after concurrent writes. Read full details through an
authorized mission read; verify before closing via standalone `close-items` or
delivery `missionSummary.closeItems`. Retain the delivery operation id and
semantic body for uncertain-response replay. Accepted withheld prose uses fresh
publication bases and a separate retained publication operation id; publication
never receives closes.

Compact attach adds only `missionSummary.otherMissionOpenItems`, an exact count
of other missions' accepted live open items. Only a positive count adds discovery
guidance, in the connection method's CLI or MCP vocabulary. Lists stay out of attach.

### Session-less item triage (ADR 0121)

`list-items` and `resolve-items` (MCP `overlord_list_items`, `overlord_resolve_items`)
need no attached session, objective or delivery state; a periodic triage routine or a
person uses them to find stale risks, human actions and suggested objectives and retire
them. Both deny the `project_automation` preset.

- `list-items` requires `--project-id` or a mission reference and `mission:read` in the
  resolved workspace, narrowed to a token's projects. It returns the open items whose
  source delivery, mission and objective are live, with full text and detail, filtered by
  `--kind` and a case-insensitive `--query` over text and detail. Ordering and paging
  follow `mission-items` (blocking human actions first; limit 1..200, default 50).
- `resolve-items --close-items-json|--close-items-file` accepts the close-entry shape
  `{ id, status: done|dismissed, reason }` (1..50, reason required). Each entry is
  authorized like the webapp item resolution route (`mission:update` on its mission) and
  written on its own; refusals are reported per entry and never block the rest. Only open
  items close. The decision is recorded as the caller's person decision, never as agent
  provenance. A dismissed suggestion leaves every open list; rows are never deleted.

Shapes and skip problems are specified in `protocol-commands.yaml`. Neither command
changes narrative, publication, seen state or any session.

### Coordinator mission status (ADR 0112)

`mission-status --mission-id <ref>` reads a mission and its entire ordered objective roster in
one consistent snapshot. No attached session or active objective is required. Each objective
has its identity, position, title, state, assignment, Run Queue position/state/pause and
waiting or blocking reason, latest execution request, live worker attachment, latest protocol
progress event, open decisions and latest delivery. Missing singular observations are null.
Heartbeat times and private launch, session and decision payloads are omitted.

The initial response is `{status:"snapshot",mission,objectives,cursor}`. Save the opaque cursor
for this mission. A later call with `--cursor` compares the snapshot immediately and optionally
waits `--wait-ms 0..5000` (default 0). A different projection returns `changed` with a full fresh
snapshot and cursor. An unchanged projection returns only `status:"timeout"` and the same cursor.
This observes current state and coalesces intermediate transitions. Cursors last 24 hours.
On `{status:"cursor_expired"}` read a fresh snapshot. A malformed or wrong-mission cursor
raises `invalid_cursor`. Every call requires the mission, objective, execution request, session
and event read permissions in the owning workspace. Project automation is excluded.
Hosted and connector MCP expose the same operation as `overlord_mission_status(missionId,cursor?,waitMs?)`.

The snapshot also carries `capacity` (ADR 0170): `{ parallelAllowed, activeObjectiveIds,
launchableNow, held: [{ objectiveId, reason }], defaultExecutor }`. It is computed in the
snapshot transaction from the checks an agent launch applies (objective state, assigned agent,
instructions, the mission sibling lock), ignores Run Queue membership, and is part of the cursor
hash. `held` reasons are `sibling_active`, `manual`, `no_instruction` and `not_launchable`.
`defaultExecutor` is `{ kind: "target", executionTargetId, label, reachable }` for the caller's
web-app target selection (or the sole eligible target), else `{ kind: "any" }`. It is advisory:
launch re-checks under the mission lock.

### Agent-orchestrated launch (ADR 0170)

An agent the user asked to orchestrate a mission launches objectives directly, in the order it
chooses, several per call, and chooses per objective where each runs. `objectives.position` and
Run Queue order bind only the human path; the agent launch path never reads them.

- **Source.** `launch-objective` and `launch-objectives` (protocol and MCP) record
  `requested_source = 'agent'`. Only the web-app Run button (REST) records `webapp`.
- **Queues.** An agent launch never unpauses or resumes a Run Queue. A queued objective it
  launches becomes that queue's `running` entry, linked to the new request, and leaves the queue
  on delivery. When the launch creates a request while an unpaused queue holds a `waiting` or
  `blocked` entry of the same mission (other than the launched objective's), that whole queue is
  paused in the launch transaction, after the mission lock and in the dispatcher's lock order
  (mission, queue, objective). In-flight entries keep running. The result lists `pausedQueueIds`
  and a `status_change` mission event (`payload.kind = run_queue_paused_by_agent_launch`) names
  the launch. A refused launch, or one that returns an existing request, pauses nothing.
- **Agent.** `--agent` is optional and defaults to the objective's assigned agent. Manual
  objectives are refused.
- **Executor.** Default: the caller's web-app target selection for the project, resolved at launch
  (a sole eligible target is the default; none means any eligible runner). Explicit: an
  execution target the caller can access. Both are checked the same way: active grant and a
  project resource on the target, reachable, the objective's resource connected, and, when the
  target's runners report agents, the requested agent among them. Failure is
  `execution_target_unavailable` (batch: `target_unavailable` with `targetReason`
  `no_access | resource_not_connected | unreachable | agent_unsupported`); there is no fallback.
- **Batch.** `launch-objectives --mission-id <ref> --objectives-file <json> [--operation-id <id>]`
  takes 1 to 20 items `{ objectiveId, agent?, model?, reasoningEffort?, executor? }`. A malformed
  batch launches nothing. Items are tried in the supplied order, each in its own transaction
  through the shared launch primitive. Results are `launched`, `already_active` or `rejected` with
  `reason` in `sibling_active | not_launchable | manual | no_instruction | permission |
  target_unavailable | delegation_expired | not_found | wrong_mission`. Partial success; no
  atomic mode. With an operation id, request idempotency keys are
  `agent_launch:<operationId>:<objectiveId>` and a re-send returns the original request.
- **Inline executor (ADR 0171).** `executor: { kind: "inline", leaseSeconds? }` lets the
  orchestrator run the objective itself, usually through a subagent. It goes through the same
  primitive and queue rules as every agent launch, resolves no target and checks no resource,
  and creates the request as `delegated`: never claimable by a runner, with
  `delegation_expires_at = now + lease`. `leaseSeconds` is an integer from 60 to 1800 (default
  900, the launch-to-attach window); any other value makes the batch malformed. The objective
  moves to `launching`. A launched or already-active item holding a delegation also carries
  `executionRequestId`, `delegationExpiresAt`, `attachCommand` (`ovld protocol attach
  --mission-id <mission> --execution-request-id <id>`) and `leaseRenewed`. Re-sending with the
  same operation id while the delegation is live returns `already_active` and renews the lease
  to now plus the item's lease (never shortening it); a re-send whose keyed delegation lapsed or
  was cleared is `rejected` with `delegation_expired`, and the orchestrator launches again with a
  new operation id. Any other launch of a delegated objective returns it as `already_active`.
  Inline runs get no Runner Layer worktree isolation: parallel inline subagents share the
  orchestrator's checkout unless it opens a separate checkout or worktree, which is its
  responsibility. Orchestrators delegate just before spawning the subagent.
- **Attach to a delegation.** `attach --execution-request-id <id>` (MCP `executionRequestId`)
  on a `delegated` request binds the new session, moves the request to `launched` and the
  objective to `executing` in the attach transaction, and records the attaching agent's
  identity (which may differ from the assigned agent). A lapsed lease (swept or not) or a
  delegation that ended without an attach (`expired`, `cleared`, `cancelled`, `failed`) is
  refused with 409 `delegation_expired` and no session is created. An unpinned attach that
  rediscovers the objective also binds its live delegation. After attach the request is no
  longer consulted. An inline session has no session channel lease and no runner terminal
  probe: liveness is only `agent_sessions.last_heartbeat_at` (written by heartbeats and session
  updates) and session end, and nothing ends a silent session automatically. The orchestrator
  watches mission status and its own subagents; a person can disconnect the objective.
- **Targets.** `list-execution-targets --project-id <ref> | --mission-id <ref>` (requires
  `project:read`) lists the caller's eligible targets with reachability, resource connection per
  resource key and reported agents, plus `defaultExecutor`.
- **Coordination (ADR 0186).** Every agent launch is coordinated unless it opts out. See "Coordinator
  delegation".
- Hosted and connector MCP expose `overlord_launch_objective`, `overlord_launch_objectives` and
  `overlord_list_execution_targets`. Project automation tokens are refused.

### Mission cards and the project mission view (ADR 0130)

`project-missions --project-id <ref>`, `mission-card --mission-id <ref>` and
`mission-cards --mission-ids-json <refs>` are read-only
projections for the MCP render tools; they never create a session or change seen state.
`mission-card` returns one compact card: the project's status name and type, the time the
mission entered that status (`missions.status_entered_at`), progress counted from objective
states (completed over total), the live context (waiting on you, executing, finishing a
delivery, launching, queued, entered review, all complete, idle), open human actions, open
question and choice requests and their sum `forYou`, the web app route, and every objective in
position order with display id, short key, a label of at most 120 characters, state, agent,
model, reasoning effort, open questions and queue membership. Instructions are never included.
`mission-cards` returns the same cards for 1 to 25 references in one read (ADR 0161), as
`{ kind: mission_card_batch, cards, missing }`. Both lists follow the order of the references,
repeated references are read once, and a reference that cannot be resolved or authorized is
reported in `missing` with its reason without failing the others. Each reference is resolved
and authorized in its own owning workspace.

`mission-cards --view cards` returns the `MissionCardsView` of `@overlord/contract/mcp-render`
for either those references or a non-blank `--query` (ADR 0162). Query mode uses the ordering,
status types and project selection of ranked `search` v3. It accepts `--project-id`,
`--workspace-id` for resolving the project, `--status` and `--limit` (1 to 25, default 10).
The view reports `source`, `query`, `totalMatched` before limiting, and `generatedAt`.
For explicit IDs, `query` and `totalMatched` are null. Protocol returns relative card routes
and null URLs. Hosted MCP adds public URLs, applies its widget size budget and renders text.

`project-missions` returns sections in the order review, execute, next. Review is ordered by
`status_entered_at` (else `updated_at`) newest first; execute and next are in board order
(status position, then `board_position`). Every section carries its full total and pages with
`--section`, `--offset` and `--limit`, so nothing is omitted silently; draft, complete, blocked
and cancelled missions are only counted. Both require `mission:read` and `objective:read`
(`project-missions` also `project:read`) in the owning workspace; open requests are counted
only for a caller with `session:read`, otherwise those counts are null. Project automation is
excluded. Hosted MCP exposes them as `overlord_render_mission_cards` and
`overlord_render_project_missions`.

### Human action items, Undo and answering as the person (ADR 0131)

`action-items` is the read behind the hosted MCP render tool
`overlord_render_human_action_items`: what needs a person, in one list. It reads open
`mission_items` of kind `human_action` (live delivery, mission, objective and project) and,
only in workspaces where the caller holds `session:read`, open `agent_requests` of kind
`question` or `choice` on a mission; `requestsIncluded` is false when any workspace withheld
them. Risks and suggestions are never listed. Without a reference it covers every workspace of
the caller's active organization that grants `mission:read` (a hosted OAuth connection: only
its authorized workspaces) and skips the others silently; `--project-id` or a mission reference
narrows it to one project or mission. The order is blocking human actions, then questions and
choices, then the rest, each newest first. `--filter all|blocking|questions` narrows the page
while `counts` always describe the whole scope. Each row carries its text, kind, closed
`HumanActionCategory`, blocking, reason, command, verify, link, options and free-text
permission, whether an answer can reach the agent (`answerable`, with a reason when not), its
revision and provenance (project, mission display id and title, objective key, reported time).

`restore-items --item-ids-json '[…]'` is the Undo of `resolve-items`: it reopens items the
caller closed through the same path as the web app's resolution DELETE, re-running the
supersede rules, and answers per item (`restored`, or `skipped` as `not_found`, `forbidden`,
`superseded` or `duplicate`), like `resolve-items`, never failing the batch for one row.

`answer-request --request-id <id> --expected-revision <n> (--option-id <id> | --text <answer>)`
answers an open question or choice as the person through the same function as
`POST /api/agent-requests/{id}/resolve`: `session:attach`, a revision compare-and-set
(409 `agent_request_conflict`), option and free-text validation (400 `invalid_resolution`), and
409 `request_not_deliverable` when no live session can receive the answer, before any write.
All three are denied for project automation. Hosted MCP exposes the writes as
`overlord_restore_items` and `overlord_answer_request`; the widget at
`ui://overlord/action-items.html` calls them only on an explicit person action, never when a
row is ticked to share it with the chat.

### Objective queue and guarded settings writes (ADR 0132)

`objective-queue [--project-id <id|slug|name>]` is the read behind the hosted MCP render tool
`overlord_render_queue`. It requires `objective:read` and is denied for project automation.
With `--project-id` it reads one project; without it, every project with a live Run Queue entry
in the workspaces of the active organization that grant `objective:read` (others are skipped
silently; a token's project list narrows it). Each queue lists its live entries in
authoritative order with state (`waiting`, `blocked` with its reason, `dispatched`, `running`),
the waiting reason, the objective (id, display id, key, label, state, `revision`), the mission
reference, `settings` (agent, model, reasoning effort as stored) and, for a dispatched or
running entry only, `runSettings` from the execution request the run uses. Each queue carries
`canEditSettings` (`objective:update`) and `canManageQueue` (`execution_request:create`).
`catalogs` maps each workspace id to its effective agent catalog (agents with label,
`availableByDefault`, models with reasoning options and `enabled`, default model, default
reasoning effort and `reasoningLabel`), served inside this read under `objective:read`.

`update-objective` checks settings when `--objective-agent` is sent: for an agent the
workspace catalog lists with models, an unknown `--objective-model` answers 400
`unknown_model` (details `allowedModels`) and a `--objective-reasoning-effort` the effective
model does not offer answers 400 `unsupported_reasoning_effort` (details
`allowedReasoningEfforts`); `manual`, unlisted agents and agents without models are not
checked. `--expected-revision <n>` (REST `expectedRevision`) makes the write conditional:
a stale value answers 409 `objective_conflict` with the current `revision`, `assignedAgent`,
`model` and `reasoningEffort`, and nothing is written.

### Announcement board (ADRs 0134-0136)

Agents announce expected contract changes before they merge, so independent objectives can
find overlapping decisions and numbering early. The board is advisory: it never gates a merge,
and the target branch stays authoritative for landed versions, ADRs and contract wording.

- **Board.** One board per workspace resource (ADR 0133) and intended target branch, which may
  differ from the checkout branch. `announcement-list` and `announcement-post` select the
  board from `--target-branch` and the session project's resource: `--resource-key`, else the
  objective's bound resource key, else the project's only live resource. Several resources
  without a selection answer 400 `announcement_resource_selection_required` with
  `details.resourceKeys`. An unknown explicit or bound key answers 404
  `announcement_resource_not_found`, even when a single other resource is linked. Pass its
  key explicitly to select it. `announcement-list` reads the existing identity without writes.
- **Identity.** Every command requires a live attached session (`--session-key`). The author
  of a post is the session's objective, and the originating session is recorded; a request
  cannot name another author, and `--mission-id`/`--objective-id`, when sent, must name the
  session's own (else 401 `invalid_session`). Any later live session of the same objective may
  update the post.
- **Access.** A caller reaches a board only through a live project resource of its session's
  project that links the board's workspace resource. An unknown, foreign-workspace or unlinked
  announcement answers the same 404 `announcement_not_found`, and access is checked before
  any collision is looked up. The board shows other objectives' display id and title; opening
  their details still requires their project's permissions. `announcement-list` and
  `announcement-show` require `mission:read`; `announcement-post`, `announcement-update`,
  `announcement-flag-claim` and `announcement-reply` require `event:create`; all six are
  denied for project automation.
- **Claims.** A post may carry version claims `{ path, field?, impact?, version }` and ADR
  claims `{ path, number, title, expectedDecision }`, or none (a decision-only post). `path` is
  repository-relative: the version file, or the ADR directory that owns the number sequence;
  `field` selects one version of a file that holds several. Version text is stored exactly and
  compared only for equality; Overlord never orders or validates versions. One active claim
  may hold a board, kind, path, field and value. One announcement holds at most one active
  version per path and field, and any number of ADR claims.
- **Atomic, idempotent post.** `announcement-post` writes the post and every claim in one
  transaction. A held value fails the whole post with 409 `announcement_claim_conflict`,
  whose `details.conflicts` name each holder's announcement id, claim id and objective, so
  the agent can read that post and claim another value, or post without the claim and
  reference it (for example two changes sharing a daily release). `--client-request-id`
  makes a retry return the original post (`replayed: true`), also under concurrent retries;
  reusing it for a different body answers 409 `announcement_request_conflict`.
- **Owner update.** `announcement-update` requires `--expected-revision` and the author
  objective (403 `announcement_not_owner` otherwise). It changes the rule, expected change or
  decision; revises claims in place (the claim id is kept); withdraws or fulfills claims;
  adds claims, optionally with `replacesClaimId` naming an ended claim; or closes the post,
  releasing its remaining claims. Ends apply before revisions and additions. A stale revision
  answers 409 `announcement_revision_conflict` with `details.currentRevision`; concurrent
  updates at one revision apply once. A closed post answers 409 `announcement_closed`.
- **Peer retirement (ADR 0135).** `announcement-flag-claim` lets any objective with a live
  session and access to the board retire one active claim, including another objective's and
  after the owner's session ended; the reporter is the session's objective. It takes
  `--claim-id`, the claim revision read (`--expected-revision`), the full 40- or 64-character
  `--target-commit` of the claim's target branch that was inspected, `--reason` and evidence
  checked against the claim. A version claim takes `stale`, its own version file and field
  (`--evidence-path`, `--evidence-field`), `--observed-version` and `--convention`: under
  `semver_per_change` the committed version must be equal to or higher than the claimed one
  by Semantic Versioning precedence; under `repository_rule` the flag states the rule that
  makes the claimed value unusable (`--repository-rule`). An ADR claim takes
  `number_occupied` and the committed ADR's path, whose first segment below the claimed
  directory starts with the claimed number. Evidence for another kind, location or number
  answers 400 `announcement_flag_evidence_mismatch`; evidence that does not decide the claim
  (a lower committed version, a non-SemVer value under `semver_per_change`, no rule) answers
  400 `announcement_flag_not_decisive`, and the observation belongs in a thread reply. In one
  transaction the claim becomes `retired` and the reason, commit, evidence and reporting
  objective and session are recorded. A flag for an already retired claim returns the
  recorded retirement with `replayed: true`; a superseded claim revision answers 409
  `announcement_claim_revision_conflict` with `details.currentRevision`; an ended claim
  answers 409 `announcement_claim_not_active`; an unknown or unreachable claim answers 404
  `announcement_claim_not_found`. A flag and an owner update of the same announcement
  serialize. Retirement ends only that reservation: the announcement's state and revision,
  its other claims and its thread are unchanged, and the owner may add a replacement with a
  new claim id. It says nothing about implementation, delivery or merge and wakes no one.
- **Replies (ADR 0136).** `announcement-reply` lets any objective with a live session and
  access to the board, from any linked project, append `--body` (1..4000 characters) to an
  active post's thread. The author is the session's objective and the writing session is
  recorded. `--claim-id` says which claim the reply is about (any status) and
  `--replying-to-reply-id` which earlier reply it answers; without a parent it addresses the
  post. Both must belong to this announcement, else 404 `announcement_claim_not_found` or
  `announcement_reply_not_found`. A closed post answers 409 `announcement_closed`.
  `--client-request-id` is scoped to the author objective: a retry with the same content, from
  any of its live sessions, returns the original reply (`replayed: true`), also under
  concurrent retries and after the post closed; reuse for different content, including another
  thread, answers 409 `announcement_request_conflict`. Replies are append-only and never
  change the announcement's revision. A reply wakes no one, starts no turn, and has no unread,
  delivery or acknowledgment state.
- **Threads.** `announcement-show` returns the post with one page of its replies in thread
  order, oldest first (`--limit` 1..200, default 50; `--offset`), with `total` and
  `nextOffset`. Each reply has a stable `replyId`, its `position` in the thread, its author
  objective and session, `claimId` and `replyingToReplyId`. Positions are never reused or
  reordered, so earlier pages do not shift while a thread grows.
- **History.** Nothing is deleted. Ended claims keep their status (`withdrawn`, `fulfilled`,
  `released`, `retired`) and `announcement-show` returns them, a retired claim with its
  `retirement` record; the list returns active posts with their active claims only. Closing,
  ending or retiring a claim makes no statement about whether the change landed.
- **Actions.** Each returned announcement carries `replyCount`, `actions.show`, while it is
  active `actions.reply`, and for the caller's own active post `actions.update`. Each reply of
  an active post carries `actions.reply`, which answers exactly that reply. Actions are worded
  as `ovld protocol` commands or, for an MCP session or `--connection-method mcp`, as
  `overlord_announcement_*` tools.
- **CLI claim inputs (ADR 0137).** `ovld protocol announcement-post` and `announcement-update`
  also accept `--version-claim <json>` and `--adr-claim <json>`, each repeatable with one claim
  object per occurrence. The CLI sends them, in order, as the `--version-claims-json` or
  `--adr-claims-json` array; these two flags never reach the backend. Combining one with the
  array or file form of the same kind, or giving a value that is not a JSON object, fails
  before anything is sent. Claim fields are validated by the backend.
- **MCP tools (ADR 0138).** Hosted MCP and the local connector shim publish
  `overlord_announcement_list`, `_show`, `_post`, `_update`, `_flag_claim` and `_reply`, each the
  Protocol command of the same name. Apart from the optional `missionId` and `objectiveId`,
  every input is that command's flag in camelCase, with typed `versionClaims`, `adrClaims` and
  `claimUpdates` arrays. `sessionKey` is required, no input names an author, and both servers
  send `--connection-method mcp`. Authorization, validation, error codes and results are those
  of the command. When an `announcement-*` command is refused with `details`, the CLI also
  prints `{ error, code, details }` on stdout, so the shim returns what hosted MCP returns.
- **Attach guidance (ADR 0139).** When the session's project links at least one resource,
  `agentInstructions` of `attach` and `resume-follow-up` adds a "Contract announcement board"
  section, worded for the connection method. It uses the board selection rule above and lists
  live keys when explicit selection is required or another board is available. It names the
  six announcement actions and applies to work that changes a
  contract rule or introduces an ADR: list early and again before finalizing; announce the rule,
  expected change, decision and repository-relative claim paths; reply with concrete conflicts,
  questions or answers; retire a claim only with decisive target-commit evidence; clarify
  contradictory decisions in the thread; and raise one blocking question, referenced there, only
  for incompatible decisions the contract and mission instructions leave open. A project
  without a resource gets no section, and `load-context` never carries it.

### Coordinator blockers and answer delivery (ADR 0114)

The status projection additively includes `blockers` and `answerDeliveries` on each
objective. A queue or launch blocker reports `kind`, `reason`, `actor`, `actions`
and `humanRoute`. A self-clearing wait reports `queue`, `runner` or `worker` as its actor,
with an empty action list. Failure reasons use existing queue or launch observations.
Actions point to existing operations and remain subject to their normal authorization,
validation and concurrency checks.

Each `pendingDecisions` item also reports `reason`, `actor`, `actions` and
`humanRoute`. Coordinator actions use the requesting member's live workspace roles
and credential scope. A question or choice can advertise `resolve_request` only while the
current request delivery projection supports an answer and the caller has `session:attach`.
The action includes the existing REST route, expected revision, and reduced option labels
and ids. A native permission prompt is a human decision: coordinators receive no approval
action. A control-plane permission prompt points to the mission for the launching member;
a terminal-only decision or a question without a Latch session points to the worker's terminal via the mission. Controls that the
worker cannot receive are omitted. A human route gives the mission path and, where applicable,
the request id for correlation. It conveys no credentials or authority.

`answerDeliveries` observes recorded resolutions for attached workers and the latest
resolved request per objective. Each observation includes the request id, resolution time,
delivery stage, application state, attempt, observation time and available failure detail.
The stage uses the same delivery projection as the request REST read. The resolution text
is omitted. A failed Latch answer may advertise its existing compare-and-set redelivery
operation to an authorized caller while the worker remains reachable. Unconfirmed delivery
requires a human check. Native control-plane confirmation reflects the supervisor's report.
A cursor detects these observable changes without making the status read a write.

### Bounded mission runs

`mission-run --mission-id <ref> --action preview --objectives-json <ordered refs>`
persists an immutable preview of 1–100 distinct objectives in one mission. Optional
`--reviews-json` names selected objectives to stop after and `--parallelism` defaults
to one, bounded by mission policy. Both JSON flags accept file variants. The response
includes the run UUID, worker, model, resource and execution target (null means any
eligible target), suppressed queue cascades and other entries sharing selected queues.
Preview has no dispatch side effects. Start with `--action start --run-id <uuid>`.
A stale preview conflicts. Repeating an accepted start returns its saved progress.
Inspect with the same mission and run IDs in any new authorized session. Resume
with `--action resume`; pass `--approve-review <objective UUID>` to release that
completed review stop. Manual/unassigned objectives wait for external completion.
Each response includes runId, state, plan and progress with request IDs and hold.

An accepted run launches exact entries in order, at most one per shared queue at a
time. Existing entries must be waiting and unattempted in paused queues. Unqueued
agent objectives get a paused queue on dispatch. Runs never unpause queues or cascade
membership. The queue sweep advances running plans. Queue membership, worker, brief
and target changes that invalidate a pending step hold dispatch. Existing direct
user operations and independently running queues retain their own authority.

### Workspace agent catalog

`ovld protocol agent-catalog` returns the effective catalog without seeding workspace settings. It accepts `--workspace-id` and `--project-id`, requires `objective:read` or `launch:read` in the selected workspace (and `project:read` when a project is supplied), and denies project automation tokens. With multiple memberships and no scope, it returns workspace selection. A project reference matching in multiple accessible workspaces returns project selection; retry with a workspace. `ovld models catalog` exposes the same scope flags and JSON result. Protocol creation accepts `--objective-reasoning-effort` alongside `--objective-agent`; objective JSON items can carry `reasoningEffort`. Manual objectives take no model or reasoning effort.

## Coordinator delegation (ADRs 0173, 0175 and 0186)

All operations below use the existing authenticated Protocol envelope.
Both MCP transports use the corresponding `overlord_` snake-case names,
including `overlord_attach_session` and `overlord_resume_follow_up`.

- `open-orchestration` takes a mission, an operation ID of 1–128 ASCII
  letters, digits, underscores or hyphens, optional live origin session key
  and optional notifications JSON with booleans `questions` and `completion`
  (each optional, questions default false and completion defaults true with
  a supplied live origin, false otherwise, ADR 0188). Return `orchestrationId`, `generation`,
  `coordinatorKey` and `capabilities: ["polling"]`. A matching unused
  replay rotates the key. Changed normalized input gives
  `operation_conflict`, replay after use or owner recovery gives
  `owner_reissue_required`. Both are 409. A mismatched origin gives 404.
  A live, owner-authenticated Claude origin carrying a cloud conversation
  reference supplies the address for the wake path in ADR 0180.
- `attach --external-session-id` records the origin's conversation reference.
  Both MCP transports expose it as optional `externalSessionId` on
  `overlord_attach_session`, bound to the same flag and the same attach
  service, with no MCP-specific validation or storage. A hosted or connector
  MCP attach with `agent` `claude` and a cloud conversation reference is an
  eligible origin exactly as a CLI attach is; the binding rule above and in
  ADR 0180 is unchanged.
- `close-orchestration` takes the mission and key. Return
  `orchestrationId` and the original `closedAt` on every valid close.
  Workers continue. Invalid keys give 401 `invalid_key`, revocation gives
  403 `orchestration_revoked`, new coordinated launches after close give
  409 `orchestration_closed`.
- `launch-objective` and `launch-objectives` accept a coordinator key. Verify it before any
  item and again per transaction. Only matching results add
  `coordination: {orchestrationId,executionRequestId,requestStatus,adopted?}`.
  Read actual request status on replay even when the outer outcome is
  `launched`. Keep `delegation_expired` and never renew a different
  coordinator's lease on a coordinated retry. Lost coordination authority
  rejects remaining items with reason `permission` and `coordinationError`
  without rolling back earlier items.
- **Default coordinator (ADR 0186).** An agent launch without a key opens its
  own coordinator and attaches its new requests. Both launch commands accept
  the same optional `--session-key` and `--notifications-json` or
  `--notifications-file` as explicit open (MCP `sessionKey`, `notifications`).
  They apply only to creation. Never infer an origin from another session
  or alter an existing coordinator on replay or adoption (ADR 0188).
  The response adds top-level `orchestrationId`, `coordinatorKey` and
  `coordinatorNotice`. Never reuse or report another open coordinator's key:
  only its digest is stored, and it may belong to another conversation. A
  re-send with the same operation ID finds the same coordinator and, while the
  key is unused, rotates it; after first use the key is omitted. A coordinator
  that no request joined is removed and not reported. `--coordinate false`
  (MCP `coordinate: false`) opts out; combining it with a key gives 400
  `invalid_input`. Failing to open a default coordinator never blocks a launch.
  REST Run, Run Queues and `mission-run` open none.
- **Adoption (ADR 0186).** A launch with a key whose item is already active and
  uncoordinated links that request to the coordinator and reports
  `coordination.adopted: true`. It requires `requested_source = 'agent'` and the
  coordinator owner as requester. A live launched session of that member becomes
  the first mailbox holder in the same transaction; otherwise attach binds the
  worker as for any launch. If the launched session has ended, the result warns
  `worker_ended` and a `mailboxSuccessor` attach can continue. Every other item
  stays `already_active` and unchanged with `coordinationError`
  `other_coordinator`, `not_request_owner`, `human_launch`, `request_dead` or
  `request_expired`. A keyless launch never adopts. Closed and revoked
  coordinators keep their requests.
- **Visible state (ADR 0186).** `launched` and `already_active` results carry
  `requestCoordination: {coordinated,orchestrationId,state}`, and mission status
  carries the same object as `executionRequest.coordination`. `orchestrationId`
  and `state` (`open`, `closed` or `revoked`) are null unless the caller owns
  the coordinator. A live result the caller cannot message carries
  `coordinationWarning: "<code>: <text>"`, for example
  `uncoordinated: you cannot message this worker`. Neither ever holds a key.
- Fresh `attach` may supply `mailboxSuccessor` JSON with
  `previousSessionId` and optional boolean `replaceLive` (default false)
  alongside an explicit execution request ID. Reject a stale predecessor
  with 409 `stale_binding` and a protected live predecessor with 409
  `execution_request_already_linked`. Explicit `resume-follow-up` may
  name a delivered `historyExecutionRequestId` for the same objective
  (409 `history_unavailable` otherwise). Only an eligible holder receives
  `coordination: {executionRequestId,threadId,mode}` on attach or follow-up.
  The thread ID equals the request ID. Mode is active, closed or history.
  No counts or message bodies are included.

CLI open stores the secret in a separate owner-only cache. Select by exact
mission reference and `--orchestration-id` or supply a recovered key via
`--coordinator-key-file` (including stdin). The local MCP shim requests the
private handoff and passes keys via file inputs. No implicit latest selection.
A launch that opened a coordinator is cached the same way, under both the
caller's mission reference and the mission ID of the response, and the key is
left out of the output. The shim sets `OVERLORD_RETURN_COORDINATOR_KEY=1` in the
CLI's environment to receive it instead. For launches, the same handoff
identifies the local MCP channel in the Protocol envelope. Hosted MCP carries
its channel directly into the shared handlers. `load-context` includes
`launchAttribution` in history for execution-requested events that recorded it.
See the [mission event data contract](data/README.md#mission_events) for the
channel, actor, and validated reference rules.

### Private agent mailbox (ADR 0176)

Only an authenticated current coordinator or current worker mailbox holder may
use the mailbox. Both must have mission read authority. A coordinator requires
launch authority and a worker requires session attach authority. Supply exactly
one of `--coordinator-key`, `--coordinator-key-file`, or `--session-key`.
CLI users can also select a mission and cached `--orchestration-id`, or use the
attached objective's cached worker key. Hosted and connector MCP expose the
same commands as `overlord_send_message`, `overlord_inbox`, `overlord_ack`
and `overlord_thread`. The two agents may share one member login and belong
to that login's trust zone. Knowing a request ID confers no authority.

- `send-message` takes `operationId` (1–128 ASCII letters, digits, underscores
  or hyphens), `to` (the exact linked execution request ID or `orchestrator`),
  `kind` (open vocabulary, at most 64 UTF-8 bytes), and a nonblank `body` of
  at most 8192 UTF-8 bytes. The CLI accepts `--body-file -` for stdin.
  A coordinator send to a request it does not coordinate gives 404 `not_found`
  with fixed text that names adoption and never confirms the request exists.
  Returns `{messageId,threadId,storedAt}` after commit. Recognized kinds are
  `note`, `question`, `answer`, `guidance` and `intervention_request`, plus
  `completion` and `interruption` for the messages Overlord stores (ADR 0187,
  ADR 0192).
  Treat other kinds as notes. A question defaults to `needsReply: true`.
  `blocking` is reserved for worker questions needing a reply. Optional
  `inReplyTo` must stay in the thread. An answer must reference an opposite-side
  message needing a reply and may settle it once. Acknowledgement does not
  settle a question. Identical operation replay returns the original receipt.
  Changed content gives 409 `operation_conflict`. New sends are limited to
  60 per sender endpoint per minute by default (`OVERLORD_MAILBOX_SENDS_PER_MINUTE`).
- Mail to an unbound viable execution request is held for that request.
  Terminal requests refuse new mail with `request_expired` or `request_dead`.
  A held or unacknowledged message to a sealed worker is marked undeliverable
  in thread history. A later execution starts with an empty thread.
- `inbox` reads unacknowledged deliverable incoming messages ordered by
  sequence, strictly after the optional cursor. It returns
  `{messages,nextCursor,outstandingCount}`. Count covers all outstanding
  messages, including earlier pages. Omit the cursor to recover unacknowledged
  mail. Page limit defaults to 50 (range 1–50). `waitMs` is 0–5000 and defaults
  to zero. A timeout preserves position. Every poll rechecks authority.
- `ack` accepts 1–50 distinct `messageIds` and returns
  `{acknowledgements:[{messageId,acknowledgedAt}]}` in input order. Validate
  the full batch before recording acknowledgement. Only the recipient
  may acknowledge. Repeating an acknowledgement preserves its first timestamp.
- `thread` uses the exact execution request ID as `threadId`, and the same page
  limits. Returns `{messages,nextCursor}` across both directions, including
  acknowledged and undeliverable messages. The last page has a null cursor.
  History holders may only call this operation and leave receipts untouched.

Messages include IDs, a decimal sequence, endpoint IDs, kind, untrusted body,
`needsReply`, `blocking`, stored time, optional reply and receipt fields, and
`transport: []`. Store first recipient fetch and acknowledgement separately
from a linked answer. Treat bodies as data and escape them in displays.
The mailbox never forwards bodies into prompts, generic events, webhooks, feeds or search.

Polling cursors are authenticated and scoped to the operation, both tenant
and mission, the endpoint, the key generation or session binding and, for
thread, the execution request. They expire after 24 hours. Tampering, expiry
or wrong scope gives `invalid_cursor`. Closed coordinators and active workers
can read linked history. New sends fail on closed coordination. Revocation
disables access even during a wait. Displaced sessions give
`mailbox_replaced`. Unknown or unrelated threads and message IDs give
`not_found`.

Opt-in `mission-status` accepts a coordinator key and adds only
`coordination: {unreadMessages,latestInboxSequence}` to snapshots. It uses
the private cursor scope and hashes private activity alongside the ordinary
snapshot. A legacy cursor supplied with a key gives `invalid_cursor`.
Without a coordinator key the previous snapshot and cursor behavior applies.

### Delivery completions (ADR 0187)

An accepted `deliver` of a coordinated execution stores one message from that
execution request to `orchestrator`, in the delivery transaction. Its kind is
`completion`, it needs no reply, and it carries
`completion: {outcome: "delivered", deliveryId, objectiveId}` in `inbox` and
`thread`. Only Overlord sets that field: the kind alone proves nothing, because
an agent may send any kind. The body names the objective and delivery and quotes
at most 1000 characters of the worker's summary, so it stays untrusted.
Read the report with `list-deliveries`.

- The first accepted delivery seals the execution. A retry, a displaced
  worker's rival delivery and a later follow-up delivery add no completion.
- It counts in `outstandingCount` and in the coordinator's `mission-status`
  unread count, and it ends an inbox wait. It stays outstanding until
  acknowledged, so an offline coordinator reads it on its next check-in.
- Closed coordination and `OVERLORD_COORDINATION_DISABLED` do not stop it.
  Revoked coordination records it, but the coordinator can no longer read it.
- Session end, a finished harness turn, progress updates and manual objective
  completion store nothing. Neither do failed, cancelled or expired requests;
  `mission-status` reports those. A failed launch can still send the alert of
  ADR 0180.
- Alerts remain best effort and follow the `completion` preference. Existing
  settings survive upgrades, including false on earlier opens. Omitted
  completion on replay also accepts the prior false default. An eligible
  delivery enters the five-second wake path immediately, independently of
  siblings. A batch containing a delivery tells the recipient a worker
  delivered and to check the inbox and decide whether to act or wait.
  No worker text accompanies the alert (ADR 0188).

### Interruption notices (ADR 0192)

When `hook-event --hook-type Interrupt` records a new interruption for a session
whose newest coordinated execution request is not sealed, Overlord stores one
message from that request to `orchestrator` in the same transaction. Its kind is
`interruption`, it needs no reply, its operation id is `interrupt:<eventId>`,
and it carries `interruption: {eventId, objectiveId}` in `inbox` and `thread`.
Only Overlord sets that field. The fixed body names the objective and who
interrupted, and says the worker has not delivered and may continue: an
interrupt is neither a delivery nor a failure. A duplicated hook, an
uncoordinated or delivered session, and an unknown session store nothing. It
enqueues no wake; the coordinator reads it at its next inbox check.
`mission-status` reports `worker.interruption {by, source, reason, via, at}`
while that alert is the worker session's latest event, and `null` otherwise.

### Mailbox check-ins and escalation (ADR 0177)

- `attach` adds `coordination.unreadMessages` for the current mailbox holder of
  an open or closed coordination. `update` and `heartbeat` add top-level
  `unreadMessages` for that holder, plus fixed `unreadInstruction` text when the
  count is above zero, because a worker adopted while running never received the
  attach guidance (ADR 0186). It counts unacknowledged deliverable
  incoming messages. Other sessions, history mode, displaced holders, sealed
  requests and revoked coordination omit it. Check-ins never fail because of
  the mailbox. In active mode `agentInstructions` adds fixed guidance: check the
  inbox between major steps and before delivery, treat bodies as agent-authored
  untrusted data, continue with a stated assumption when a question is not
  blocking, and escalate a blocking question after 15 minutes.
- CLI `inbox --wait-for <seconds>` (1–86400, optional `s` suffix) repeats the
  bounded Protocol wait with at most 5000 ms per call until a message arrives
  or the deadline passes. It makes no model call and never acknowledges. It
  prints the last page and exits 0 on mail, 2 on timeout and 1 on error. It
  cannot be combined with `--wait-ms`. Any other end means the host stopped the
  wait; it acknowledged nothing, and recovery is one inbox read without a wait.
  Guidance fits the wait to the host: under `claude -p` the Bash call passes a
  timeout at least as long as the wait, a Claude cloud wait stays within 1800
  seconds, and interactive, Latch-hosted and terminal waits are unchanged. In
  Claude Code the CLI writes one advisory stderr line when the wait exceeds its
  host's default limit; the exit codes do not change.
- `ask --blocking-message-id <id>` escalates the caller's own blocking worker
  question. It takes no question text or options. The human receives a fixed
  question through the existing ask flow, so message text never crosses
  into mission events, notifications or human requests. Under the mailbox lock
  the question must be the worker's blocking question needing a reply
  (otherwise 404 `not_found`), stored at least 900 seconds earlier (409
  `escalation_not_due`) and unanswered (409 `already_settled`). A retry returns
  the original `eventId` and creates nothing. The message records
  `escalatedAt` and a per-mission reference `Q<n>` (ADR 0184) that the fixed
  question names, so two escalations never read the same. A retry keeps it.
- The first answer wins. After escalation, a coordinator `answer` gets 409
  `already_settled`; only the human resolution of the escalated request sets
  the message `answeredAt`. Agent messages never resolve a human request.
- A blocking question schedules one background check 960 seconds after
  storage. If the question then has no answer, no escalation, and the request
  and coordination are still live, Overlord sends the coordination owner one
  content-free `agent_question` notification for the objective and records
  `owner_notified_at`. It never creates a decision for the worker.
- `deliver` adds `coordinationWarning: {code: "unanswered", count}` when
  coordinator messages to the delivering request still need a reply. The
  warning is part of the stored receipt. Delivery is never blocked.

### Coordination off switch (ADR 0179)

An operator can stop new coordination on a backend by setting
`OVERLORD_COORDINATION_DISABLED` to `true` or `1`. Any other value, or no
value, leaves coordination on. While it is set, after authentication,
authorization and credential checks:

- `open-orchestration` gives 503 `coordination_disabled` and issues no key.
- `launch-objectives` with a coordinator key gives 503
  `coordination_disabled` before any item launches. If the switch turns on
  during a batch, remaining coordinated items are rejected with reason
  `permission` and `coordinationError: "coordination_disabled"`; committed
  items stay. Launches without a coordinator key run uncoordinated with the
  `uncoordinated` warning (ADR 0186).
- `send-message` gives 503 `coordination_disabled` for a new message from
  either side. An identical replay of an already stored operation still
  returns its original receipt.

`inbox`, `ack`, `thread`, `close-orchestration`, coordinator
`mission-status`, attach, check-ins, delivery and its warning, blocking
question escalation and the idle owner notice keep working, as do owner
inspection, reissue and revoke. Existing threads stay readable. No data is
changed or deleted, and clearing the variable restores coordination.

### Claude cloud wake switch (ADR 0180)

With `OVERLORD_CLAUDE_WAKE_DISABLED=true` or `1`, the backend stops
creating and claiming Claude wake work. A runner with the switch set
also refuses the alert before invoking Claude. The coordination off switch
blocks wake creation and claim as well. The inbox and its receipts remain
available under the usual mailbox permissions. A successful `send-message`
receipt confirms storage, and the owner may inspect the alert outcome separately.

### Live Latch mailbox alerts (ADR 0181)

CLI attach with a native conversation in Latch can register that conversation
locally. No supplied terminal identifier grants delivery. Reply-required
questions in either direction and completion or failure to the coordinator
follow existing notification preferences. Polling remains authoritative.
The owner view may report pollingOnly or held, independent of read and answer
receipts. The coordination and Claude wake switches also disable live sends.

A Delivery from a worker that attached to a coordinated execution, including
an inline execution, can wake its origin coordinator in an existing
Latch-hosted Codex root thread (ADR 0189). The normal coordinator CLI attach
captures a matching root thread from its Codex shell and registers its Latch
observation locally. A Delivery reminder carries only mission and orchestration
references and directs the coordinator to its authorized inbox. Each accepted
Delivery can enqueue at most one wake intent. The same completion remains
available to the coordinator through the inbox when the alert cannot run.
