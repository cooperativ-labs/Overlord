# MCP Module

The MCP module exposes a hosted Model Context Protocol endpoint for cloud
agents such as ChatGPT, Claude, and other MCP clients.

## Status

The hosted implementation is mounted by the backend when
`OVERLORD_MCP_ENABLED=true` and, in hosted production, published at
`https://mcp.ovld.ai` by the gateway in [`gateway.ts`](gateway.ts) (Railway
service `overlord-mcp`, [ADR 0168](../contract/decisions/0168-hosted-mcp-gateway.md)).
Hosted connections use `https://mcp.ovld.ai`. The former
`https://app.ovld.ai/mcp` connector is retired (ADR 0169).

Backend routes:

- `GET /mcp` returns HTTP 405 with `Allow: POST`.
- `POST /mcp` accepts one JSON-RPC MCP message per request. Use `initialize`,
  `tools/list` and `resources/list` to discover server capabilities.
- `GET /.well-known/oauth-protected-resource`
- `GET /.well-known/oauth-protected-resource/mcp` (backend path-aware discovery)
- `GET /.well-known/oauth-authorization-server`
- `POST /oauth/register`
- `GET /oauth/authorize` (redirects to the web approval page)
- `POST /oauth/token`
- `POST /oauth/revoke`

Public URLs on `https://mcp.ovld.ai` (the gateway forwards only these, over
Railway private networking, and serves its own `GET /health`):

| Request | Backend handler |
| --- | --- |
| `GET /`, `POST /` | `/mcp` (no redirect) |
| `GET /.well-known/oauth-protected-resource` | same path; `resource` and issuer are `https://mcp.ovld.ai` |
| `GET /.well-known/oauth-authorization-server` | same path; endpoints are `https://mcp.ovld.ai/oauth/{authorize,register,token,revoke}` |
| `GET /oauth/authorize` | redirects the browser to the consent page `https://app.ovld.ai/oauth/approve` |
| `POST /oauth/register`, `/oauth/token`, `/oauth/revoke` | same paths |

The public ChatGPT Apps surface uses Apps SDK-compatible metadata: every tool
has an input/output schema and safety annotation, and tools may point at
the bundled `ui://overlord/*` widget resources. The widgets are self-contained
MCP Apps HTML (one file each, empty CSP); they render a tool result and may
call this server's own tools through the host, but make no network or iframe
requests of their own (ADR 0129).

The endpoint is intentionally backend-hosted, not a CLI shim. Local connector
MCP scripts for Codex, Cursor, and Antigravity continue to use `ovld protocol`
for checkout-local workflows. The Claude Code plugin registers its local shim
in hooks mode. Claude Code can coordinate via the CLI or a separate MCP
connection. Claude web chats use a hosted MCP connection.

## Authentication

MCP requests must authenticate through the backend Auth Layer before tools are
listed or invoked. Unauthenticated `POST /mcp` calls return a `WWW-Authenticate:
Bearer` challenge that points clients at the protected-resource metadata.

OAuth-aware clients can use dynamic client registration followed by an
authorization-code + PKCE flow. Approval happens in the web app at
`/oauth/approve`; it selects exactly one organization and either explicit
workspace consent or the all-current-and-future option for that organization.
Approval creates a scoped `USER_TOKEN` with the `mission_lifecycle` preset;
each call is still narrowed by the holder's live memberships and workspace RBAC.
An empty explicit consent list fails closed. Refresh tokens are not issued in
contract version `0`.

When a client supplies an OAuth `resource` parameter, Overlord binds it to the
canonical resource at approval and token exchange: `OVERLORD_MCP_PUBLIC_URL`
(`https://mcp.ovld.ai`, with one optional trailing slash). With no separate MCP
origin it is the web-origin `/mcp` URL. A mismatch returns
`invalid_target`, while missing, denied, expired, revoked, or malformed access
credentials receive an OAuth-compatible `401` challenge on `POST /mcp`.

### Hosted environment settings

Railway project **Overlord**, environment **production**. Apply in this order;
each row lists its rollback. See [`.railway/README.md`](../.railway/README.md) for
the full procedure and IaC plan.

| Target | Setting | Value | Verify | Rollback |
| --- | --- | --- | --- | --- |
| `overlord-mcp` (IaC) | `OVERLORD_MCP_PUBLIC_URL` | `https://mcp.ovld.ai` | `GET https://mcp.ovld.ai/health` returns `{"ok":true}` over valid TLS | Delete the service or revert the IaC |
| `overlord-mcp` (IaC) | `OVERLORD_MCP_UPSTREAM_URL` | `http://${{overlord-backend.RAILWAY_PRIVATE_DOMAIN}}:8080` | Unauthenticated `POST https://mcp.ovld.ai/` returns `401` with `WWW-Authenticate` naming `https://mcp.ovld.ai/.well-known/oauth-protected-resource`; `502` means the upstream is unreachable | Revert the IaC |
| `overlord-backend` | `OVERLORD_MCP_ENABLED` | `true` (confirm) | `/mcp` answers | Previous value |
| `overlord-backend` | `OVERLORD_WEBAPP_PUBLIC_URL` | `https://app.ovld.ai` (browser consent) | `GET https://mcp.ovld.ai/oauth/authorize?...` redirects to `https://app.ovld.ai/oauth/approve` | Previous value |
| `overlord-backend` | `OVERLORD_MCP_PUBLIC_URL` | `https://mcp.ovld.ai` (set **last**, after the gateway is healthy) | Both discovery documents on `mcp.ovld.ai` show `resource`, issuer and `registration`/`token`/`revocation` endpoints on `mcp.ovld.ai`, `authorization_endpoint` `https://mcp.ovld.ai/oauth/authorize`; a controlled OAuth flow and authenticated tool call succeed | Record the previous value first; restore it, or `railway variable delete OVERLORD_MCP_PUBLIC_URL --service overlord-backend` if it was absent |
| Vercel web | `OVERLORD_BACKEND_URL`, `OVERLORD_WEBAPP_PUBLIC_URL` | `https://backend.ovld.ai`, `https://app.ovld.ai` (unchanged) | Settings → Agents & MCP shows `https://mcp.ovld.ai` and the advertised authorization endpoint | none needed |

Both origins must be HTTPS origins with no path. Self-hosted and local
deployments omit `OVERLORD_MCP_PUBLIC_URL` and keep the `/mcp` resource on
their own origin. Point self-hosted clients at the resource returned by
the backend's protected-resource metadata.

## Tools

The current tool catalog is mission-first:

- `overlord_resolve_project`
- `overlord_create_project`
- `overlord_list_project_statuses` — read one project's board columns (names and order are per project; the status type is not)
- `overlord_search_missions`
- `overlord_list_agent_catalog` — reads the effective agent and model catalog with `objective:read` or `launch:read`. Pass `projectId` to select the project's workspace, or `workspaceId` to select it directly. Project scope requires `project:read`. Project automation tokens are denied.
- `overlord_create_mission` — requires `projectId`, unless `unassignedToProject: true` deliberately creates an account-owned inbox item; optional `agent` / `model` / `reasoningEffort` assign the initial objective's launch selection in the same call; optional `resourceKey` and `assignedTo` (the workspace member who owns the mission)
- `overlord_create_inbox_item`
- `overlord_load_mission_context` — returns objective assignment fields for the agent, model, thinking level, and resource
- `overlord_update_mission_due_date` — set, change or clear (`clearDueDate: true`) a mission due date; requires `mission:update`, and clearing keeps any linked schedule
- `overlord_mission_status` — read every objective with its blockers, responsible actors, available actions and decision routes, plus launch `capacity`; reuse the `cursor` to wait for changes
- `overlord_mission_run` — preview, start, inspect or resume an ordered run of objectives with review stops
- `overlord_render_mission_cards`, `overlord_render_project_missions`, `overlord_render_human_action_items`, `overlord_render_queue` — read-only render tools that draw widgets and return the same data as text (described below)
- `overlord_list_items` — triage the open risks, human actions and suggested objectives of one project or mission, without an attached session
- `overlord_mission_items` — read all open items of the attached session’s mission with full text and detail, paged
- `overlord_project_items` — discover open items on other missions in the attached session’s project, ranked against the files the objective changed
- `overlord_close_items` — close verified open items in the attached session’s project as done or dismissed, with a reason, without delivering
- `overlord_resolve_items` — close open items as the person, without an attached session; needs `mission:update` per item
- `overlord_restore_items` — undo a resolution by reopening done or dismissed items
- `overlord_answer_request` — answer an open agent question or choice as the person
- `overlord_changes` — read one objective's synchronized changed-file evidence (`ObjectiveFileChangesDto`, server scope, capped at 200)
- `overlord_delivery_receipt` — read your own accepted deliver/record-work receipt by `operationId` or `deliveryId` (for example after a lost response)
- `overlord_report_draft` — read your session's provisional report draft and what deliver would seal from it
- `overlord_delivery_summary_context` — read your own accepted delivery's mission-summary publication opportunity and a fresh baseline (after the summary was withheld or omitted)
- `overlord_publish_delivery_summary` — publish one reconciled mission headline and summary for that delivery, with a required `operationId` you choose and reuse; stale prose never rejects a delivery, and nothing generates the summary for you
- `overlord_announcement_list` — list the active announcements of one board (`targetBranch`, optional `resourceKey`) with their claims, paged with `limit` / `offset` until `nextOffset` is null; requires a live attached `sessionKey`
- `overlord_announcement_show` — read one announcement (`announcementId`) with every claim and a reply thread paged with `limit` / `offset`; requires a live attached `sessionKey`
- `overlord_announcement_post` — announce an expected contract change: `targetBranch`, `rule` and `expectedChange` are required, with optional `resourceKey`, `expectedDecision`, `versionClaims` and `adrClaims`; `clientRequestId` makes retries safe; requires a live attached `sessionKey`
- `overlord_announcement_update` — edit, re-claim or close your objective's announcement (`announcementId`) at the required `expectedRevision`: optional `rule`, `expectedChange`, `expectedDecision` or `clearExpectedDecision`, new `versionClaims` / `adrClaims`, `claimUpdates` (revise, withdraw or fulfill a claim), and `close` with `closeNote`; requires a live attached `sessionKey`
- `overlord_announcement_flag_claim` — retire one active claim with decisive target-commit evidence: `claimId`, the claim's `expectedRevision`, `targetCommit`, `reason` and `evidencePath` are required, with optional `evidenceField`, `observedVersion`, `convention` and `repositoryRule`; requires a live attached `sessionKey`
- `overlord_announcement_reply` — append a reply (`announcementId` and `body` required), optionally with `claimId` and `replyingToReplyId`; `clientRequestId` makes retries safe; requires a live attached `sessionKey`
- `overlord_list_deliveries` — read a `{ items, total, limit }` page of normalized delivery summaries, verification/follow-up notes, and authoritative delivery evidence for one mission
- `overlord_launch_objective` — launch one objective as an agent (`requested_source: agent`, agent defaults to the assigned agent); this is distinct from attaching the MCP agent to work
- `overlord_launch_objectives` — orchestrate a mission: launch 1–20 objectives in the agent's own order with a per-objective executor (`default`, `target` or `inline`: a `delegated` reservation a subagent binds with `overlord_attach_session` `executionRequestId`) and per-item results; agent launches never resume a Run Queue and pause a running queue holding waiting objectives of the same mission
- `overlord_open_orchestration`, `overlord_close_orchestration` — open a coordinator on a mission (returns the private `coordinatorKey`) and close it; workers keep running after a close
- `overlord_send_message`, `overlord_inbox`, `overlord_ack`, `overlord_thread` — private messages between a coordinator and the workers it launched; pass exactly one of `coordinatorKey` or `sessionKey`
- `overlord_list_execution_targets` — read-only list of the targets the user can launch a project's objectives on, with reachability, resource connection, reported agents and the default executor
- `overlord_reorder_objectives` — explicitly replace one mission's complete order of unstarted (draft/submitted) objectives
- `overlord_add_objectives`
- `overlord_update_objective` — rewrite the title in any state, turn auto-advance on or off, edit instruction text or the `summary` (or request one with `summaryRequest`) on draft objectives, reassign with `agent` (plus `model` / `reasoningEffort`; `manual`, alias `human`, assigns a person), and/or set `resourceKey` on an unstarted objective; optional `expectedRevision` refuses a stale write with 409 `objective_conflict`
- `overlord_delete_missions` — bulk soft-delete one to 100 missions atomically (also soft-deletes live objectives); requires `confirm: true` after the resolved list is shown to and approved by the user
- `overlord_delete_objectives` — bulk soft-delete one to 100 objectives atomically (also removes live Run Queue membership); requires `confirm: true` after the resolved list is shown to and approved by the user
- `overlord_list_run_queues` — read compact or full live Run Queue state before changing it
- `overlord_reorder_run_queue` — atomically replace every entry in one Run Queue
- `overlord_queue_objective` — add, move, or remove one objective from the authoritative project Run Queue, including front or one-based rank placement
- `overlord_manage_run_queue` — create, rename, pause, resume, delete, or reorder queue definitions (full-scope token required), or retry one held Run Queue entry with `action: 'retry_entry'` (uses `execution_request:create`, not a full-scope token)
- `overlord_attach_session`
- `overlord_update_session`
- `overlord_deliver_session`
- `overlord_resume_follow_up` — reopen a completed objective for follow-up work the user asked for; returns a fresh `sessionKey`
- `overlord_add_artifact` — create a mission artifact mid-turn without delivering (type / label / contentText / externalUrl) via Protocol `add-artifact`
- `overlord_update_artifact` — revise an existing mission artifact in place (label / contentText / externalUrl) via Protocol `update-artifact`
- `overlord_record_work` — record work already finished in chat as one review-column mission (completed objective, optional declared paths, Gemini delivery summary), no attach/deliver cycle

Widgets are attached to project resolution, the mission, action item and queue
render tools, and delivery results:

- `ui://overlord/project-selector.html`
- `ui://overlord/mission-cards.html` (`overlord_render_mission_cards`)
- `ui://overlord/project-missions.html` (`overlord_render_project_missions`)
- `ui://overlord/action-items.html` (`overlord_render_human_action_items`)
- `ui://overlord/objective-queue.html` (`overlord_render_queue`)
- `ui://overlord/file-changes.html` (`overlord_deliver_session`, `overlord_record_work`; serves the delivery-result view)

Mission data is drawn only by the read-only render tools (ADR 0130).
`overlord_render_mission_cards` shows one mission, an explicit set of ids, or the top
results of a search; `overlord_render_project_missions` shows one project as review
(most recently entered first), executing and next sections in board order. Both return
plain text a text-only client can show, plus compact structured content for the widget.
`overlord_search_missions` and `overlord_load_mission_context` return data only and draw
nothing.

`overlord_render_human_action_items` (ADR 0131) shows what needs a person: open human
actions and open agent questions or choices across all of the caller's projects, one
project or one mission, blocking first, then questions, then the rest, newest first, with
All, Blocking and Questions filters. Ticking a row only shares its id and title with the
chat. Mark done and Dismiss confirm first and call `overlord_resolve_items`; Undo calls
`overlord_restore_items`; answering a question or choice calls `overlord_answer_request`,
which needs the request's `expectedRevision` and refuses with `agent_request_conflict` or
`request_not_deliverable` instead of overwriting.

`overlord_render_queue` (ADR 0132) shows the Run Queue of one project, or of every project
with queued work, in execution order. Each row has agent, model and thinking menus built
only from the workspace agent catalog, which the tool returns with the queue. A change
calls `overlord_update_objective` with all three settings and the row's `expectedRevision`;
the server checks the model and level against the catalog (`unknown_model`,
`unsupported_reasoning_effort`) and refuses a stale revision with 409 `objective_conflict`.
An agent change sends that agent's defaults; a model change that drops the level resets it.
Dispatched and running rows are locked and show the settings their run uses. Up and down
call `overlord_reorder_run_queue` with the whole order and reload on
`invalid_run_queue_order`; Remove confirms in place and calls `overlord_queue_objective`
with `remove: true` (the objective stays, at the end of its mission). For bulk requests a
model reads the queue, makes the writes with the data tools, then renders it again.

### Widgets and UI capability (ADR 0129)

Widget HTML is built by [`packages/mcp-ui`](../packages/mcp-ui) (`yarn mcp-ui:build`), one
self-contained file per widget on the `@modelcontextprotocol/ext-apps` `App` bridge, with the
Overlord tokens and status presentation shared with the web app through
[`packages/presentation`](../packages/presentation). [`widgets.ts`](widgets.ts) serves the built
file from `OVERLORD_MCP_UI_DIST`, `packages/mcp-ui/dist` or `backend/mcp-ui` (staged by
`build:server`). Without a build, `resources/read` fails with a "widgets are not built" error, and
`build:server` itself fails unless `NODE_ENV=development`. The four render tools and project
selection have their own widgets, as do delivery results. A delivery result shows that
the work landed, what happened to the mission summary, the sealed report and changed files, with the
delivery, operation and event ids and the agent instruction kept small. The resource URI stays
`file-changes.html` so hosts that cached it keep working.

`initialize` reads `capabilities.extensions["io.modelcontextprotocol/ui"]` and answers an
`Mcp-Session-Id` header ([`client-sessions.ts`](client-sessions.ts)). For a session without the
extension, `tools/list` omits `_meta.ui` and `resources/list` is empty;
tool handlers receive the same `McpRequestContext` so render tools can omit UI metadata. A request
without a held session keeps the metadata and is never refused.

To try a widget in the ext-apps `basic-host`, run
`yarn workspace @overlord/mcp-ui preview:server`. It builds the widgets, including the dev-only
placeholder that the production build leaves out (it exercises theme, host context and every bridge
call), and starts an unauthenticated preview server on `127.0.0.1:3901/mcp`. Then point `basic-host` at it with `SERVERS='["http://127.0.0.1:3901/mcp"]'`.

Tool definitions (names, descriptions, schemas, annotations) live once in
`packages/contract/src/mcp-tools.ts`. [`tool-catalog.ts`](tool-catalog.ts) adds
only the MCP Apps widget `_meta` and the `execution.taskSupport` of the task-capable
tools ([`tasks.ts`](tasks.ts) holds the task store), and the local connector MCP bridge for Codex,
Cursor, and Antigravity has its `tools` array generated from the same module
(`yarn connectors:mcp-tools`). The local projection omits `outputSchema`
because the bridge forwards Protocol output without wrapping arrays.

### Tasks

An MCP client that supports tasks (MCP 2025-11-25) may run `overlord_deliver_session`
and `overlord_record_work` as tasks: both list `execution.taskSupport: optional`, and
`initialize` declares task-augmented `tools/call` with `tasks/list` and without
`tasks/cancel`, because a started delivery cannot be withdrawn. The call returns a task
at once; poll `tasks/get` and read the tool result with `tasks/result`. A tool error
fails the task, and `tasks/result` returns the same `isError` result a direct call
would. Tasks are visible only to the caller that created them and live in the server's
memory: a default ttl of 15 minutes (60 at most), and at most 10 unfinished per caller.
If a task is lost, for example to a server restart, read the outcome with
`overlord_delivery_receipt` using the `operationId` you sent. Every other tool, and
every call without a task, answers directly as before. The local connector shim does
not offer tasks.

### Addressing a mission or an objective

Most mission-scoped tools take `objectiveId` — an objective UUID or a display
id such as `coo:756.k7xm` — alongside `missionId`. A display id already names
its parent mission, so `missionId` is **optional** whenever one is supplied:
`overlord_load_mission_context`, `overlord_list_deliveries`,
`overlord_attach_session`, `overlord_update_session`, `overlord_deliver_session`,
`overlord_add_artifact`, `overlord_add_objectives`, and `overlord_update_artifact`
all derive it. An objective **UUID** names no mission and still needs `missionId`.

`overlord_launch_objective`, `overlord_queue_objective`, and
`overlord_update_objective` **require** `objectiveId` as the primary argument —
a display id is enough on its own.

On `overlord_load_mission_context` and `overlord_attach_session` the objective is
also a _pin_: it selects which objective to read or execute. That is the only way
to address a mission running objectives in parallel, where rediscovering "the
active objective" is ambiguous and returns `ambiguous_active_objective`. On
`overlord_add_artifact` it stamps objective provenance when no live `sessionKey`
is available. On `overlord_add_objectives` and `overlord_update_artifact` it only
supplies the mission scope.

`overlord_create_mission` accepts optional top-level `autoAdvance` (boolean;
default false); `overlord_add_objectives` accepts the same `autoAdvance` flag
per-item inside its `objectives` array. Both map to authoritative Run Queue
membership. `overlord_update_objective` maps its `autoAdvance` compatibility
input the same way. Use `overlord_list_run_queues` before queue mutations;
`overlord_reorder_run_queue` requires every live entry exactly once and returns
the current order when it cannot safely apply a request. `overlord_queue_objective`
adds, moves, or removes one objective with optional queue, predecessor, front,
or one-based rank placement. `overlord_manage_run_queue` owns queue-definition
lifecycle (`create`/`update`/`delete`/`reorder_queues`) and also retries one
held entry via `action: 'retry_entry'`. Entry operations — `overlord_queue_objective`,
`overlord_reorder_run_queue`, and `retry_entry` — require `execution_request:create`;
the queue-definition actions require `project:update` and therefore need a
full-scope token.
The returned `autoAdvance` field is deprecated and derived from live `queueEntry`
membership; legacy storage writes retire next release and column removal requires
a later contract bump.

Hosted MCP cannot observe an agent's local current working directory. Tools
that create project missions require explicit `projectId`; clients should call
`overlord_resolve_project` first when project identity comes from an exposed
repository resource carrying `.overlord/project.json`. If that file lists
multiple projects, use the entry with `isPrimary: true` (also the top-level
`projectId`) unless the caller names a different linked project.

### Search v3

`overlord_search_missions` returns grouped `SearchResponseV3` mission anchors
with matched objectives and deliveries. It accepts project and workspace
references, status/resource/date filters, `entityTypes`, `objectiveStates`,
`matchesPerResult`, and `detail` (`compact` by default, `full` for child
snippets and metadata). Compact retains child IDs and objective display IDs for
navigation. Artifacts are not indexed. Read `workspaceCounts`, `entityCounts`,
and `truncatedCandidates` before asserting completeness; `fallback` mode is a
recency listing rather than a text-match result.

Ranked search never proves that no mission mentions something. Pass `reference`
with `projectId` for the exhaustive exact-reference mode (contract v155): it
returns `MissionReferenceSearchResponse` — every live mission in that project
whose live objective text contains the case-sensitive whole token, with
`statusType` and matching objectives — and pages with `cursor` until
`complete` is true. Only `workspaceId`, `limit` (1-100, default 50), and
`cursor` may accompany it. Knowledgebase Feature handoff uses the canonical
token `kb-feature:<origin>/<workspace>/<node uuid>`.

`overlord_deliver_session` accepts the same optional `artifacts` shape as the
Protocol delivery operation — still valid when finishing a turn. Agents can also
publish artifacts mid-turn with `overlord_add_artifact` (Protocol `add-artifact` /
REST `POST /api/missions/:id/artifacts`) without delivering; artifacts are
validated and persisted by the existing Protocol/REST service layer, never
directly by MCP.

`overlord_deliver_session` and `overlord_record_work` accept an optional
`operationId`: a retry identity the caller chooses before the first call and sends
unchanged on every retry of that attempt. A retry then returns the original result
(`replayed: true`) instead of delivering or recording twice; the same id with a
different request fails with `delivery_operation_conflict`. The tools never generate
an id themselves. `overlord_delivery_receipt` reads the caller's accepted receipt by
`operationId` or `deliveryId`.

`overlord_deliver_session` and `overlord_record_work` also accept an optional
`missionSummary`: an agent-written `headline` (one sentence, at most 140 characters)
and `summary` (Markdown, at most 1,200 characters) for the whole mission. On
`overlord_deliver_session`, send `baseContentRevision` and `baseEvidenceRevision` from
the attach `missionSummary` baseline; it may also carry `closeItems`. Stale or absent
prose never rejects the delivery: the result then says how to publish once with
`overlord_publish_delivery_summary`. `overlord_record_work` needs no base revision.

Draft report evidence is opt-in: `overlord_update_session` accepts `reportDraft
{ operationId, expectedRevision, operations }` (with it, `summary` is optional) to
record provisional risks, human actions, tradeoffs, deferred work and assumptions by
stable `entryId`. The caller chooses the batch `operationId` and resends the same batch
on retry; the server returns the original receipt instead of applying it twice. Read
`overlord_report_draft` before delivering and pass its `revision` as
`reportDraft.expectedRevision` on `overlord_deliver_session`, which seals the draft.
Drafts never become mission items before that.

`overlord_update_session`, `overlord_deliver_session`, and `overlord_record_work`
accept optional `declaredPaths`: canonical repository-relative paths written by
shell commands, generators, or scripts that native capture could not name. They
are stored as `agent_declared` evidence, never gate delivery, and are not an
exhaustive list. Per-file change rationales and `changedFiles` are retired.

`overlord_changes` (Protocol `objective-changes` / REST
`GET /api/missions/:id/file-changes?objectiveId=`) reads the synchronized
changed-file evidence of one objective as `ObjectiveFileChangesDto` (scope
`server_objective`, capped at 200 with `total`/`truncated`, plus capture
diagnostics). It never includes unsynchronized local evidence; the CLI-local
`ovld protocol changes` read is a different, local-only surface.

`overlord_update_artifact` is the supported way to revise such an artifact later
(for example during a follow-up objective) without creating a duplicate. It
requires the current `expectedRevision` and forwards to Protocol
`update-artifact`, which uses the same service as REST
`PATCH /api/missions/:id/artifacts/:artifactId`.

## Boundaries

MCP handlers call existing service/protocol functions and rely on their RBAC
checks. They must not write database tables directly. Hosted MCP intentionally
does not expose local filesystem inspection, runner queue claiming, execution
target mutation, or branch actions.

## Orchestrate from ChatGPT or Claude

To orchestrate a mission, read `capacity` from `overlord_mission_status`, pick
targets with `overlord_list_execution_targets`, and launch with
`overlord_launch_objectives` in your own order (see
`connectors/core/overlord-mission/reference/orchestration.md`). The bounded run
below is the separate queue-based coordinator.

## Coordinate from ChatGPT or Claude

In a chat connected to hosted Overlord MCP, have the coordinator use these tools.
Overlord launches workers in their configured harnesses, where each worker
follows its own attach response.

1. Call `overlord_mission_status({ missionId })` for the full roster. Read the
   briefs for the intended objectives using `overlord_load_mission_context` and
   their objective display IDs.
2. Call `overlord_mission_run` with `action: "preview"`, `missionId`, ordered
   `objectiveIds`, optional `parallelism` and `reviewAfter`. Review assignments,
   models, resources, targets, suppressed cascades and shared-queue peers. Start
   the accepted scope with `action: "start"` and the returned `runId`. Reuse
   that ID if the start response is lost. If the preview is stale, preview again.
3. Pass the latest `cursor` to `overlord_mission_status` with `waitMs` up to
   5000. Keep the cursor on timeout. On `cursor_expired`, read without it. Check
   execution requests and worker attachment separately. For blockers, follow the
   reported actor, available actions and human route. Let self-clearing waits
   advance. Send native approvals to the responsible person. If an action has
   no matching connected tool, hand it off through its reported route. Check
   answer delivery for application or failure where supported.
4. Save the mission ID, run ID, cursor and pending review or decision for a
   handoff. In a fresh authorized chat, inspect with `action: "inspect"` and
   the same `runId`. At a review stop, use `overlord_list_deliveries` and
   the worker brief to check the outcome. Once approved, resume with
   `action: "resume"` and the completed objective UUID in `approveReview`.
5. Compare each selected objective's delivery and verification evidence with
   its brief. Report any missing evidence or pending manual work.

`overlord_add_objectives` does not expose per-item reasoning effort through MCP; use `overlord_update_objective` to set it after adding an objective.
