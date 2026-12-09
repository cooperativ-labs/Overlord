# Overlord MCP Apps: design board findings and implementation plan

Mission coo:1469, objective coo:1469.7d3w. Status: for design review. Nothing here is built.

- Design board: https://claude.ai/artifact/C9DabsEfU7WTEmmrfbyCom
- Contract impact of this objective (design and this plan): **none**. No interface, schema or behaviour changes.
- Contract impact of the proposed build: **minor**. New MCP tools and UI resource URIs, an amended widget rule, one new column, one grant change. No tool is renamed or removed. Each follow-up objective must land its contract change with its code (`yarn version:contract minor`), with decision records where noted.

## 1. What the board covers

| Board | Content |
|---|---|
| 1 | Mission Card, compact and expanded (working prototype) |
| 2 | Project Mission View, desktop and mobile |
| 3 | Human Action Items, desktop and mobile (select, expand, confirm-then-resolve) |
| 4 | Objective Queue, desktop and mobile (working agent, model and thinking menus, save and rollback) |
| 5 | Loading, empty, error, stale write, ambiguous request, text fallback |
| 6 | Light and dark theme and what comes from the host |
| 7 | Interaction and context handoff flows |
| 8 | Portable standard versus host-specific features, host support |
| 9 | Reuse, gaps, decisions, follow-up objectives |

All mission data on the board is sample data.

## 2. Findings from the code

### Design system and reusable pieces

- Tokens: `webapp/web/styles.css` (Tailwind v4, oklch values, `.dark` class, default theme dark). Fonts: Space Grotesk (display), Inter (body), IBM Plex Mono, self-hosted through @fontsource.
- Status colour and icon by status type: `STATUS_CONFIG` in `webapp/web/components/ui.tsx`. `project_statuses` has no colour column; projects rename and reorder statuses, so widgets show the project's status **name** and colour by **type**.
- Mission card: `webapp/web/pages/MissionCard*.tsx`. The board card shows the completed objective count only; the mission panel's Objectives pill shows completed/total. The widget uses completed/total.
- Objective states: `ObjectiveStateIcon.tsx`, `OBJECTIVE_STATE_LABEL`. Closed set `draft, submitted, launching, executing, pending_delivery, complete`, plus the waiting-on-an-answer overlay.
- Human actions: `components/mission-summary/MissionSummaryActions.tsx`, `HumanActionDetails.tsx`.
- Queue: `components/run-queue/RunQueuePanel.tsx`, `queue-entry-status.ts`. Rows show no agent, model or thinking level today.
- Agent, model, thinking selector: `components/objectives/AgentModelSelector.tsx` (three columns in a popover). The reasoning column label comes from the catalog (`reasoningLabel`: "Thinking", "Effort" for Codex).

### MCP server

- Hand-written JSON-RPC dispatcher in `mcp/server.ts`, protocol `2025-11-25`, no MCP SDK. Tool catalog: `packages/contract/src/mcp-tools.ts`. Results carry text and `structuredContent`.
- Four MCP Apps widgets already exist in `mcp/widgets.ts` (`ui://overlord/project-selector.html`, `mission-list.html`, `objective-viewer.html`, `file-changes.html`), bound in `mcp/tool-catalog.ts` with `_meta.ui.resourceUri` and the legacy `openai/outputTemplate` alias. They share one generic key/value template and make no tool calls.
- Contract rule (`contract/architecture.md`, MCP widget safety): widgets are self-contained HTML that render only the associated tool's `structuredContent`, with no third-party frames, credentials or unrestricted network. The MCP component owns "MCP Apps resource URI patterns".

### Gaps that the design depends on

1. **No timestamp for entering a status.** `missions` has no `status_changed_at`. The change feed (`entity_changes`, rows whose changed fields include `status_id`) is the only accurate source; it also records no-op re-saves and can be pruned. `board_position` is a proxy that breaks when someone reorders the column.
2. **Queue entries hold no model or reasoning effort.** `run_queue_entries` has neither. The dispatcher reads `assigned_agent, model, reasoning_effort` from `objectives` at dispatch and snapshots them onto the execution request. Editing the objective after dispatch does not change the run in flight. Agent, model and effort edits have no state lock.
3. **No catalog validation and no revision guard.** `overlord_update_objective` stores model and effort trimmed, without checking the agent catalog. Changing the agent clears model and effort that are not sent with it. `ObjectiveDto.revision` exists but is not accepted as a precondition. Queue reorder is guarded by set equality (`invalid_run_queue_order`, with `currentOrder` in the error details).
4. **Catalog not reachable from hosted connections.** `overlord_list_agent_catalog` is uncommitted work in progress in the tree (contract 182.26.0, decision 0127). Its handler requires `launch:read`, which `MISSION_LIFECYCLE_GRANTS` does not include, so a hosted OAuth caller would be refused.
5. **No MCP tool answers a question.** Open `agent_requests` of kind `question` or `choice` are answered only through `POST /api/agent-requests/:id/resolve`.
6. **No UI capability detection.** The server does not read `capabilities.extensions["io.modelcontextprotocol/ui"]` from `initialize`.

## 3. Standard check (9 December 2026)

Sources: the ext-apps repository and specification (stable revision `2026-01-26`, extension id `io.modelcontextprotocol/ui`, SDK `@modelcontextprotocol/ext-apps` 2.1.0; npm `latest` tag still points at 2.0.4, so pin the version), Anthropic's connector docs, OpenAI's Apps SDK docs.

Portable and used: `ui://` resources with `text/html;profile=mcp-app`; `_meta.ui.resourceUri`; tool input and result notifications; `tools/call` from the view; `ui/update-model-context`; `ui/message`; `ui/open-link`; `ui/request-display-mode` (inline, fullscreen); host context (theme, container dimensions, safe-area insets, platform, standard CSS variables); tool annotations.

Host-specific and not used: ChatGPT `setWidgetState`, `requestModal`, file upload, checkout, `openai/*` metadata; Claude `preferredDisplayMode`, side panel; picture-in-picture (optional in the standard, absent in Claude). Draft-only and not used: file download, app-provided tools, sampling.

Host notes that shape the design:

- Claude mobile caps and clips inline height, so lists page with Show more instead of scrolling inside the frame.
- Claude limits `ui/message` to 8,000 characters of text on a user gesture and may ask the person first.
- Claude tool results over roughly 150,000 characters may never reach the view, so render tools return a compact projection and page.
- Claude's handling of `ui/update-model-context` is not documented. The Ask agent button (`ui/message`) is the fallback for context handoff.
- ChatGPT requires `readOnlyHint`, `destructiveHint` and `openWorldHint` as explicit booleans and confirms write tools by default.
- ChatGPT desktop app support is not stated in any official source; test before claiming it.
- ext-apps 2.x needs `@modelcontextprotocol/client@^2`, zod 4.2 or later and Node 20 or later. Only the view uses the SDK; the server keeps its own dispatcher.

## 4. Design decisions

- **Render tools are separate from data tools.** Four new read-only tools carry the UI link. Existing data tools stop mounting widgets, so background lookups stay quiet. Proposed names: `overlord_render_mission_cards`, `overlord_render_project_missions`, `overlord_render_human_action_items`, `overlord_render_queue`. Descriptions say when to use them, so a model finds them without a local skill.
- **Widgets write through existing tools** by `tools/call`: `overlord_update_objective`, `overlord_reorder_run_queue`, `overlord_queue_objective`, `overlord_resolve_items`. No direct network access; the CSP stays empty.
- **Every render tool returns text and structured content** that stand alone, for CLI and text-only hosts.
- **State authority is the server.** A widget keeps no state across reloads. After each write it re-reads and shows what the server holds.
- **Queue writes** always send agent, model and effort together, because the server clears the ones left out on an agent change. On an agent change the widget sends that agent's `defaultModel` and `defaultReasoningEffort` and says so in the row. A model change that drops the current level resets it to default and says so.
- **Running rows are locked** with the settings that run uses.
- **Resolution is explicit.** Ticking an item only shares it with the chat. Mark done asks for confirmation and an optional reason (280 characters, the backend limit).
- **Human Action Items lists** open `human_action` mission items (blocking first) and open question or choice requests. Risks and suggestions stay out. Categories are the backend's closed set.
- **Theme.** Overlord tokens inside the widget; the host supplies light or dark, the ground, safe areas and (recommended for v1) fonts.

## 5. Decisions needed at review

1. In Review ordering: add `missions.status_entered_at` with a backfill from the change feed (recommended), or derive from the change feed on each read.
2. Fonts: host fonts in v1 (recommended), or inline the three Overlord faces in every resource.
3. Existing four widgets: move UI links from data tools to the render tools (recommended), or keep both.
4. Questions: answer in the widget with a new MCP tool (recommended), or show read-only with a link.
5. Reorder control: up and down buttons as drawn, or add drag.

## 6. Proposed follow-up objectives

Each is one objective in mission coo:1469, in this order. Each declares its own contract impact when planned.

1. **Widget foundations.** Add a `packages/mcp-ui` workspace (Vite, React, Tailwind v4 tokens shared with `webapp/web/styles.css`) that builds one self-contained HTML file per widget; `mcp/widgets.ts` serves the built files. Host bridge on the ext-apps `App` class, theme from host context, shared presentation pieces (status config, objective state icons, formatters) moved where both the web app and the widgets can import them. Read the client's UI capability in `initialize`. Amend the widget rule in `contract/architecture.md` to allow host-mediated tool calls, with a decision record. Done when a placeholder widget built by the package renders in the ext-apps basic-host in light and dark, and a client without the UI capability gets text only.
2. **Mission Card and Project Mission View.** `overlord_render_mission_cards` and `overlord_render_project_missions` with compact projections, paging, refresh and text fallback; the status-entered timestamp (migration, backfill, decision record). Done when "show missions for <project>" renders review (latest five and total), executing and next in board order, and each card expands to its objectives.
3. **Human Action Items.** `overlord_render_human_action_items` over open human actions and open requests, cross-project or one project; confirm-then-resolve through `overlord_resolve_items` with per-item results; an answer tool for question and choice requests; selection shared through model context with the message button as fallback. Done when an item can be resolved and undone, a stale item reports why it was skipped, and the agent can act on selected IDs without the person repeating them.
4. **Objective Queue.** `overlord_render_queue` joining entries, objective settings and the catalog; catalog access for hosted connections (grant change, decision record); server-side validation of model and effort against the catalog and an optional `expectedRevision` on objective update; reorder and remove with the documented side effects stated in the UI. Done when changing agent, model or effort in a row persists, an invalid or stale write rolls back with the reason, and a dispatched row is locked.
5. **Integration testing.** Automated checks against the ext-apps basic-host and MCP Inspector in CI (resource metadata, capability fallback, each widget's render and write paths); a manual pass on Claude web, desktop, iOS and Android and on ChatGPT web and mobile; keyboard, screen-reader and contrast checks; update `mcp/docs/chatgpt-app-publication.md`. Done when the matrix is recorded with results per host and every failure has an owner.

## 7. Impact of the proposed contract changes on other modules

| Change | Modules affected |
|---|---|
| New render tools and UI resource URIs | MCP server, `packages/contract` tool catalog, generated connector catalog (`yarn connectors:mcp-tools`), connector versions, docs |
| Widget rule amended to allow host-mediated tool calls | Contract (`architecture.md`, decision record), MCP server |
| `missions.status_entered_at` | Database migrations (SQLite and Postgres), `contract/data/README.md`, core mission service (every status write path), OpenAPI `MissionDto`, generated API types, web app and mobile only if they choose to show it |
| Catalog validation and `expectedRevision` on objective update | Backend objective update path, OpenAPI `UpdateObjectiveBody`, CLI protocol flags, web app (new 409 to handle only if it sends the field) |
| `launch:read` in the hosted grant | `auth` permissions, `contract/authorization.md`, decision record |
| Answer tool for requests | MCP server, tool catalog, backend agent-request service (reuse of the REST resolve path) |
