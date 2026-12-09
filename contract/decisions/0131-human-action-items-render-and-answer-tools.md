# ADR 0131: Human action items render tool, Undo and answering as the person

Date: 2026-12-09
Status: accepted
Supersedes: none
Contract impact: minor

## Context

Mission coo:1469 brings interactive MCP Apps to ChatGPT and Claude. Board 3 of the approved
design board draws **For you**: the open things that need a person, in one list. It covers
every project of the caller, or one project, or one mission.

The data already exists in two places:

- `mission_items` of kind `human_action`, from deliveries;
- `agent_requests` of kind `question` or `choice`, from `ovld protocol ask`.

Three gaps stood in the way:

- **No cross-project read.** `list-items` (ADR 0121) reads one project or one mission. It does not read agent requests.
- **No Undo.** `resolve-items` closes items, but only the web app could reopen one.
- **No way to answer.** Only the web app could answer a question, through `POST /api/agent-requests/{id}/resolve`.

The board has three requirements:

- **Ticking shares only.** Ticking a row must share it with the chat and never resolve it.
- **Resolving is explicit.** Resolving opens a confirmation and can be undone.
- **A stale row is explained.** A stale row (superseded by a newer delivery) is explained in place, and never fails the batch.

The widget may not reach the network. Every change goes through host-proxied `tools/call`.

## Decision

1. **Protocol `action-items`** is a read-only subcommand. It denies project automation and authorizes in its handler.
   - **Scope.** Without a reference, it reads every workspace of the active organization that grants `mission:read`.
     - A hosted OAuth connection reads only its authorized workspaces.
     - Other workspaces are skipped silently.
     - `--project-id` or a mission reference narrows the read to one workspace.
     - A token's project list also narrows the reader.
   - **Rows.**
     - Open human actions with a live delivery, mission, objective and project.
     - Open question and choice requests on a mission, read only where the caller holds `session:read`. `requestsIncluded` reports when requests were withheld.
     - Risks and suggestions are never listed.
     - Category is the closed `HumanActionCategory` set. An unknown stored value reads as `other`.
   - **Order.**
     - Blocking human actions first, then questions and choices, then the rest.
     - Within each group, newest `reportedAt` first.
   - **Filtering and paging.**
     - `--filter all|blocking|questions` narrows the page. `counts` always describe the whole scope.
     - `--limit` is 1..100 and defaults to 25.
   - **Bounds and answerability.**
     - At most 500 rows per kind and workspace are read, and `capped` says when that bound was hit.
     - Each request row carries `answerable` and a reason when it is not. This comes from the same delivery-mode rule the web app uses.
2. **Protocol `restore-items`** is the Undo of `resolve-items`.
   - It takes 1..50 ids, each authorized on its own mission.
   - It reopens through the web app's resolution DELETE path, so the supersede rules run again.
   - It answers per item: `restored` (with `changed`), or `skipped` as `not_found`, `forbidden`, `superseded` or `duplicate`.
3. **Protocol `answer-request`** answers as the person through `answerAgentRequestAsPerson`.
   - This function was extracted unchanged from the REST `POST /api/agent-requests/{id}/resolve` handler, so both paths share it.
   - It requires `session:attach`.
   - **Refusals.**
     - A stale `--expected-revision` answers 409 `agent_request_conflict`.
     - An unknown option, or text the request does not allow, answers 400 `invalid_resolution`.
     - A request no live session can receive answers 409 `request_not_deliverable`, before any write.
4. **MCP tools.**
   - `overlord_render_human_action_items` is read-only and mounts `ui://overlord/action-items.html`. It returns standalone text plus `ActionItemsView` structured content (`@overlord/contract/mcp-render`), kept under 110,000 characters by paging.
   - `overlord_restore_items` and `overlord_answer_request` are write tools. Neither is destructive, and neither has a widget.
   - The local connector shim gains all three.
5. **Widget** (board 3, with the empty state from board 5).
   - **Selection.**
     - Ticking a row publishes the selected ids and titles with `ui/update-model-context`. Each call replaces the last.
     - "Ask agent about these" sends a `ui/message` of at most 8,000 characters.
     - Neither changes anything.
   - **Resolving.**
     - Mark done and Dismiss open an in-place confirmation with an optional reason of at most 280 characters. If the reason is empty, the widget writes a default reason, because `resolve-items` requires one.
     - The confirmation then calls `overlord_resolve_items`.
   - **Undo** calls `overlord_restore_items`.
   - **Answering.**
     - Options and free text (when allowed) call `overlord_answer_request` with the row's revision.
     - A request that cannot be answered shows its reason instead of buttons.
   - **After a write.**
     - Every write is followed by a re-read.
     - The row keeps the server's per-item answer in place: closed, stale with the reason, answered, or refused. Refresh clears it.
   - **Read-only hosts.** On a host without `tools/call`, the widget is read-only and says so.

## Consequences

- A person can triage what needs them across projects in chat without opening the web app. The agent receives the selected ids, so the person never retypes them.
- The CLI help, `protocol-commands.yaml` and the subcommand permission table gain:
  - `action-items` (`mission:read`);
  - `restore-items` (`mission:update`);
  - `answer-request` (`session:attach`).
- `answer-request` lets any caller holding `session:attach` answer as the person, as the REST route already did. The MCP tool description tells the model to answer only when the person asked. In the widget, an option button is itself the person's answer, so it answers without a second confirmation (the board's design); resolving still confirms.
- The "all projects" read runs one query per workspace and kind. Organizations with many workspaces pay for that linearly. It is bounded by the 500-row cap.

## Alternatives considered

- **Extend `list-items` with requests and an all-projects scope.** Rejected for two reasons:
  - Its response shape (`detail` objects, three kinds) and its project-or-mission requirement are relied on by agents.
  - A new, person-shaped view keeps both contracts simple.
- **Answer through the session channel directly.** Rejected: it would duplicate the revision compare-and-set and the delivery refusal that the REST handler already enforces.
- **Resolve on tick.** Rejected by the board: ticking is how a person points the agent at rows, and it must be safe.
