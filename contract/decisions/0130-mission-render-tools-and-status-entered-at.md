# ADR 0130: Mission render tools and status entry time

Date: 2026-12-09
Status: accepted
Supersedes: none
Contract impact: minor

## Context

Mission coo:1469 brings interactive MCP Apps to ChatGPT and Claude. ADR 0129 laid the widget
foundations. The hosted server still mounted the generic `structured-result` page on
`overlord_search_missions` (`ui://overlord/mission-list.html`) and
`overlord_load_mission_context` (`ui://overlord/objective-viewer.html`). Every background lookup
by the model therefore opened a widget that drew a key/value dump of a large result.

The approved design board (boards 1, 2 and 5) draws two views:

- **Mission Card.** A compact row with:
  - title, display id and the project's status name;
  - live context (waiting on you, executing, queued);
  - completed/total progress, one segment per objective;
  - a For you count.

  It expands to the objectives in mission order, each with agent, model and short key.
- **Project Mission View.** One project stacked as:
  - review, the five most recently *entered* first, with Show more;
  - every executing mission, in board order;
  - every next mission, in board order.

"Recently entered" is not knowable from the data model. `missions.updated_at` moves on every
edit, and the change feed is pruned by retention.

Hosts drop tool results above roughly 150,000 characters before a view receives them. A
text-only client must still get the same answer.

## Decision

1. **`missions.status_entered_at`** (nullable `TimestampUTC`, SQLite and Postgres) records
   when the mission entered its current status.
   - Every write that changes `status_id` sets it in the same statement:
     - insert;
     - `moveMissionToReview` / `moveMissionToExecute`;
     - PATCH;
     - project move;
     - board reorder;
     - scheduled duplicate.
   - Re-saving the same status leaves it unchanged.
   - Backfill, best effort, takes the first of:
     1. the newest change-feed `update` whose changed fields include `status_id`;
     2. the mission's `insert` row;
     3. `updated_at`.
   - `MissionDto.statusEnteredAt` exposes it as an optional, additive field.
2. **Protocol reads.** Two read-only subcommands back the views. Both deny project automation.
   - `mission-card --mission-id` returns one compact card.
     - Progress is counted from objective states, never from mission status.
     - Labels are at most 120 characters, and instructions are never included.
     - Open question and choice requests are counted only for a caller with `session:read`, else null.
   - `project-missions --project-id [--section --offset --limit]` returns review, execute and next, in that order.
     - Each section carries its full total and `nextOffset`.
     - Draft, complete, blocked and cancelled missions are only counted, in `excluded`.
3. **Render tools.** Mission data is drawn only by two read-only tools, and their descriptions say when to use each:
   - `overlord_render_mission_cards` (`ui://overlord/mission-cards.html`) takes:
     - up to 25 explicit ids, read one by one so each routes to its own workspace; or
     - a query whose top search results are shown.

     Unreadable ids are listed in `missing`.
   - `overlord_render_project_missions` (`ui://overlord/project-missions.html`).

   Names are resolved first with `overlord_resolve_project` / `overlord_search_missions`. Both
   tools return standalone text (the board 5 fallback) plus `structuredContent` typed by
   `@overlord/contract/mcp-render`.
   - The structured content is held under 110,000 characters by paging the largest section (moving its `nextOffset`), never by dropping missions silently.
   - `card.url` and `project.url` join the web route to the request's web public origin, for `Open in Overlord` through `ui/open-link`.
4. **Retirement.** `overlord_search_missions` and `overlord_load_mission_context` mount no widget. The `mission-list` and `objective-viewer` templates are removed.
5. **Widgets.** The two widgets share one Mission Card component.
   - Refresh, section Show more and the card's Launch action go through host-proxied `tools/call`.
   - The Launch action requires an inline confirmation and is offered only when nothing runs or is queued and the next objective has an agent.
   - Review and Answer open Overlord.

## Consequences

- Clients that relied on a widget rendering after `overlord_search_missions` or `overlord_load_mission_context` now see text only from those tools. They show missions with the render tools instead.
- Backfilled `status_entered_at` values can be later than the true entry:
  - the change feed also records no-op status re-saves;
  - retention may have pruned the real transition.

  Values written from now on are exact.
- The CLI help, `protocol-commands.yaml` and the subcommand permission table gain `mission-card` and `project-missions`. The connector shim catalog gains the two render tools (without widgets).

## Alternatives considered

- **Order review by `updated_at`.** Rejected: any edit would reorder the section.
- **Read the change feed at query time.** Rejected: it is pruned and costly per mission.
- **Card sets through one batched cross-workspace query.** Rejected: per-id Protocol reads reuse workspace routing and RBAC unchanged.
