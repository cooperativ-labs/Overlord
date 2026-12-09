# ADR 0132: Objective queue render tool and guarded settings writes

Date: 2026-12-09
Status: accepted
Supersedes: none
Contract impact: minor

## Context

Mission coo:1469 brings interactive MCP Apps to ChatGPT and Claude. Board 4 of the approved
design board draws the **Run Queue**: the queued objective executions of a project in their
authoritative order. Each row has three compact inline menus: agent, model, and thinking (or
effort). The row also lets a person move an entry up or down, or remove it.

Four gaps stood in the way:

- **No settings in the queue read.** `run-queue` lists entries but not each objective's agent,
  model, reasoning effort and revision.
- **No catalog for a reader.** `agent-catalog` requires `launch:read`. A person who can only
  read and edit objectives could not see which models and levels exist. The widget may not
  hardcode them.
- **No model check.** `update-objective` stored any model and effort string. A typo, or a level
  the model does not have, was saved and only failed at dispatch.
- **No guard for concurrent edits.** Two writers changing the same objective silently
  overwrote each other.

The widget may not reach the network. Every change goes through host-proxied `tools/call`.

## Decision

1. **Protocol `objective-queue`** is a read-only subcommand. It requires `objective:read`,
   denies project automation, and authorizes in its handler.
   - **Scope.** With `--project-id`, one project. Without it, every project with a live entry
     across the workspaces of the active organization that grant `objective:read`. Other
     workspaces are skipped silently, and a token's project list narrows the reader.
   - **Entries.** Each queue's live entries in authoritative order. Each entry carries:
     - its state (`waiting`, `blocked` with the blocked reason, `dispatched`, `running`), the
       waiting reason, and the objective it waits on;
     - the objective's id, display id, key, label, state and **revision**;
     - the mission reference (id, display id, title, web route);
     - `settings` (agent, model, reasoning effort) as stored on the objective;
     - `runSettings`, only for dispatched or running entries: the agent, model and effort
       snapshot on the execution request that the run uses.
   - **Permissions per queue.** `canEditSettings` (`objective:update`) and `canManageQueue`
     (`execution_request:create`), so the widget can degrade instead of failing a write.
   - **Catalog.** `catalogs` is keyed by workspace and served **inside this read** under
     `objective:read`, rather than through a new grant on `agent-catalog`. Each agent carries
     key, label, `availableByDefault`, models (id, display name, reasoning options, enabled),
     default model, default reasoning effort, and `reasoningLabel`. The catalog names model
     ids and labels only; it carries no credentials or prices.
2. **`update-objective` checks settings against the workspace catalog** (Protocol, so the CLI
   and MCP; the web REST route is unchanged).
   - The check runs when an agent is sent.
   - Agent `manual`, an agent the catalog does not list, and an agent with no models are not
     checked, as before.
   - A model the agent does not list answers 400 `unknown_model` with `allowedModels`.
   - An effort the effective model (the model sent, else the agent's default model) does not
     offer answers 400 `unsupported_reasoning_effort` with `allowedReasoningEfforts`.
   - Nothing is written on a refusal.
3. **`update-objective` accepts `--expected-revision <n>`** (OpenAPI `expectedRevision` on
   `UpdateObjectiveBody`, MCP `expectedRevision`).
   - The repository compares it inside the write transaction and on the `UPDATE` itself.
   - A stale value answers 409 `objective_conflict` with the current `revision`,
     `assignedAgent`, `model` and `reasoningEffort`, and writes nothing.
   - Omitting it keeps the previous last-writer-wins behaviour.
4. **MCP tool `overlord_render_queue`** is read-only and mounts
   `ui://overlord/objective-queue.html`.
   - It returns standalone text (every queue, entry, setting, run setting, hold and the
     catalog) plus `ObjectiveQueueView` structured content (`@overlord/contract/mcp-render`).
     The structured content is kept under 110,000 characters by trimming trailing entries and
     setting `truncated`.
   - Its description tells a model to handle bulk requests ("set everything to high thinking",
     "move the docs work to the end") by reading this view or the data tools, making the
     writes with `overlord_update_objective` and `overlord_reorder_run_queue`, then rendering
     again. It mutates only when the person explicitly asks.
   - The local connector shim gains it, and passes `expectedRevision` on update.
5. **Widget** (board 4).
   - **Menus.** Agent, model and thinking menus are built only from the catalog. The thinking
     menu uses the agent's `reasoningLabel` and is disabled when the model has no levels.
   - **Writes.** Every write sends agent, model and effort together with the row's revision.
     - An agent change sends that agent's default model and level and says so in the row.
     - A model change that drops the current level resets it to the default and says so.
     - The row shows Saving, then re-reads. A refusal or a 20-second timeout restores the
       server's value, gives the reason and offers Retry.
   - **Locked rows.** A dispatched or running row is locked and shows the settings its run
     uses. When dispatch wins the race, the row says which settings the run uses and that
     the change is saved for later runs.
   - **No agent.** A row blocked with `no_agent` prompts for an agent.
   - **Order.** Up and down send the whole order to `overlord_reorder_run_queue`. They never
     move a dispatched or running entry, or move past one. On `invalid_run_queue_order` the
     widget reloads and names the live order from `details.currentOrder`.
   - **Remove.** Remove asks in place: "Remove from the queue? The objective stays in its
     mission, at the end." It then calls `overlord_queue_objective` with `remove: true`, never
     the force variant.
   - **Read-only.** A host without `tools/call`, or a caller without the permission, gets the
     settings as text and no controls.
   - **Mobile.** Under 520px of container width the menus move to a second row, and every
     control is 44px.

## Consequences

- A person can review and retune queued work in chat without opening the web app. A model
  can apply bulk natural-language changes through the data tools and show the result.
- Settings mistakes fail at write time with the allowed values instead of at dispatch.
- Concurrent edits from the widget, the web app and agents can no longer silently overwrite
  each other when the writer sends a revision.
- Any holder of `objective:read` can now see the workspace's agent catalog through this view.
  The catalog was already visible in the web app to members who could create objectives. It
  contains no secrets.
- The CLI help, `protocol-commands.yaml` and the subcommand permission table gain
  `objective-queue` (`objective:read`) and `--expected-revision` on `update-objective`.
- The "all projects" read runs one query set per project with a live entry.

## Alternatives considered

- **Grant `agent-catalog` to `objective:read`.** Rejected: it widens a standalone read for one
  view, and the widget would need a second call before it can render.
- **Validate in the web REST route too.** Deferred: the web app already offers only catalog
  values, and changing the REST contract needs its own client migration.
- **Hardcode the levels in the widget.** Rejected by the objective: catalogs differ by
  workspace and change over time.
