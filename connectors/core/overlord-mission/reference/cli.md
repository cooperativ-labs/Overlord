# CLI Command Reference

## Mission due dates

Set or change a due date with `ovld protocol update-mission-due-date
--mission-id <id> --due-datetime <ISO-8601 datetime>`. Remove it with
`--clear-due-date`. Exactly one action is required, and the caller needs
`mission:update`. Clearing the due date leaves any linked schedule unchanged.

## Addressing a mission or an objective

Every `ovld protocol` subcommand that takes `--mission-id` also takes
`--objective-id`, and an objective **display** id (`coo:756.k7xm`) already names
its mission — so `--mission-id` is optional whenever you pass one:

```bash
ovld protocol update --objective-id coo:756.k7xm --summary "..."      # mission derived
ovld protocol update --mission-id coo:756 --objective-id coo:756.k7xm # same thing
```

Use the objective form when reconnecting to a mission that is running more than
one objective: "the active objective" is ambiguous there, and commands that
rediscover it (`attach`, `load-context`, `connect`) fail with
`ambiguous_active_objective` until you name one.

An objective **UUID** carries no parent mission, so it still needs
`--mission-id` next to it. The CLI also fills `--objective-id` in from
`OVERLORD_OBJECTIVE_ID` on session-scoped commands, so a launched agent rarely
types it at all. Two commands deliberately never inherit it:
`update-objective` (the id names the row being changed) and `discuss-objective`
(it wants a draft, not the objective already executing).

## Attach

```bash
ovld protocol attach --mission-id $MISSION_ID [--objective-id $OVERLORD_OBJECTIVE_ID]
ovld protocol attach --objective-id coo:756.k7xm
```

`attach` establishes the objective/session binding used by the local change ledger. It does not snapshot or diff the working tree.

After attach, follow the instructions in the attach response.

## Update

```bash
ovld protocol update --session-key <sessionKey> --mission-id $MISSION_ID --summary "What you did and why." --phase execute
```

### Draft report evidence (opt-in)

When the attach instructions or the user opt you in, record report evidence while you work
instead of reconstructing it at delivery. Batch discoveries (a few per update), not one
call per tool use. Each batch carries **your own** `operationId`: choose it before sending
and keep it in the file you send, so re-running the same command after a timeout replays
the original result instead of applying it twice.

```bash
cat > /tmp/draft-batch.json <<'JSON'
{ "operationId": "risks-0001", "expectedRevision": 0,
  "operations": [
    { "op": "upsert", "entryId": "risk-cache", "kind": "known_risk",
      "content": { "text": "Inferred: the new index build locks mission_items; production-sized writes can stall for minutes. Decide: concurrent build or off-peak." } } ] }
JSON
ovld protocol update --session-key <sessionKey> --mission-id $MISSION_ID \
  --report-draft-file /tmp/draft-batch.json
```

- Kinds: `human_action`, `tradeoff`, `deferred_work` (the deliver report shapes) and
  `known_risk`, `assumption` (`{ "text" }`). Upsert the same `entryId` to amend an
  observation; `withdraw` it with a reason once resolved. At most 12 active entries per kind.
  A `known_risk` follows the attach response's known-risk rules: only a credible,
  consequential failure that could change whether the PM ships, narrows the rollout, or
  prioritizes follow-up. Routine verification gaps and rollout steps are not risks.
- Send the revision from the previous result as `expectedRevision`. `409
  report_draft_conflict` means nothing was applied; the printed details carry the fresh draft.
- Before delivering, read it once: `ovld protocol report-draft --session-key <sessionKey>
  --mission-id $MISSION_ID`. Fix what the `inspection` warns about, then deliver with
  `--expected-draft-revision <revision>`. A session with a draft cannot deliver without it.
- Draft entries are provisional: they become mission items only when deliver seals them.
- After `attach`, `reportDraft.abandoned` lists drafts an earlier execution of this objective
  left behind; import the observations that still apply with `{ "op": "import",
  "sourceDraftId": "...", "sourceEntryId": "..." }`.

## Heartbeat

```bash
ovld protocol heartbeat --session-key <sessionKey> --mission-id $MISSION_ID --phase execute --note "Running the integration suite"
```

Use `heartbeat` for liveness pings and transient UI telemetry when you have no meaningful narrative summary to post. It updates the attached session without creating a mission event.

Supported `--phase` values:

- `draft`
- `execute`
- `review`
- `deliver`
- `complete`
- `blocked`
- `cancelled`

These are hardcoded CLI-supported values for the `--phase` flag. They are not user-defined phase types.

Event types:

- `update` for standard progress updates
- `user_follow_up` — only when the `UserPromptSubmit` hook is unavailable; the hook normally posts follow-ups to the activity feed
- `alert` for warnings or non-blocking issues
- `discussion_summary` for important discussion outcomes that should remain visible on the mission
- `decision` for explicit non-file decisions made during follow-up discussion

- Post-delivery follow-up modes:

- User follow-up messages default to `discussion` intent while the mission is in review.
- After the user explicitly requests more implementation, use `ovld protocol resume-follow-up --mission-id $MISSION_ID --objective-id <delivered-objective-id>`. Use its fresh key for progress and delivery.
- Use `--follow-up-intent pending_delivery` when implementation is complete but final delivery is still being prepared.

## Ask

```bash
ovld protocol ask --session-key <sessionKey> --mission-id $MISSION_ID --question "Specific question for the PM."
```

## Deliver

```bash
ovld protocol deliver --session-key <sessionKey> \
  --mission-id $MISSION_ID \
  --summary "Narrative: what you did and next steps."
```

This is the normal delivery shape: a summary is sufficient. The CLI syncs objective-ledger
evidence independently before the lifecycle transition; tracking gaps and sync failures never
block delivery. Write the summary by behavior or component (outcome, why, verification, and
limitations); there is no per-file explanation input.

Artifacts and a delivery report remain optional annotations when they add review value. Use
`--payload-json` when the full delivery object fits comfortably inline (roughly under 8 KB).
Larger inline `--*-json` values are rejected; stream them through the corresponding `--*-file -`
flag.

If `heartbeat` succeeds but `deliver` or `update` fails, the session is likely fine — retry with the corresponding `--*-file -` flag instead of inline `--*-json`.

### Lost responses and retries

`deliver` and `record-work` are safe to retry. Before sending, the CLI saves an owner-only
attempt record with an operation id. If the command times out or the process restarts, run
the **same command again**: it reuses that operation id and Overlord returns the original
result (`"replayed": true`) instead of delivering or recording twice. Never work around a
timeout by changing the request or starting a new operation.

- `--retry-operation <id>` resumes a saved attempt by id (the stderr warning names it); a
  different request is refused.
- `--operation-id <id>` sends an id you keep yourself (8-128 of `A-Z a-z 0-9 . _ : -`).
- `--new-operation` starts separate work, for example recording identical `record-work`
  twice on purpose. An identical `record-work` that was already accepted is otherwise refused.
- `ovld protocol delivery-receipt --operation-id <id>` (or `--delivery-id`) shows your
  accepted receipt. A not-found answer does not prove the attempt failed: retry the same
  operation instead.
- A session delivers once. `409 delivery_already_accepted` prints the existing `deliveryId`:
  do not deliver again; use `resume-follow-up` for new work.

### Delivery payloads

Mission summary, delivery report, changed-files reads and missed-path declarations follow the
attach response instructions. Shapes, limits and error examples:
[mission-summary.md](mission-summary.md).

### Shared worktree safety (critical)

The working tree may contain file changes from **other agents, missions, or objectives** running concurrently in the same checkout or worktree. Those changes are **not yours to undo**.

**Never revert, delete, or restore another agent's work to make delivery succeed.** This includes:

- `git checkout`, `git restore`, `git reset`, or any command that rolls back uncommitted edits you did not make for this mission
- Deleting or overwriting files you do not recognize as your own

If `git status` shows dirty paths outside your work, leave them intact. The ledger is evidence
about the addressed objective, not an ownership arbiter for a shared worktree. Read-only work
uses the same summary-only delivery as every other objective.

Ordinary deliver artifacts should use `next_steps`, `test_results`, `migration`, `note`, `url`, or `decision`.

## Project Discovery And Mission Creation

When creating missions from within a repository:

- Prefer `create` by default for draft mission creation.
- Use `prompt` only when the user explicitly asks to start execution immediately.
- `create`, `prompt`, and `record-work` require an explicit `--project-id`; use `discover-project` first when the project is known only from the checkout. They never infer a destination project.
- Use `create --unassigned-to-project` only when the user deliberately requests an account-owned inbox capture.
- Create multiple missions when each prompt represents a different feature or goal.
- Add objectives to the same mission when each prompt is a sequential step toward the same feature or goal; use `ovld protocol add-objectives --mission-id <mission_id> --objectives-json '[{"instructions":"..."}]'`.
- `create` and `prompt` accept `--objective-instructions` or `--objective-instructions-file` for one objective and `--objective-summary` or `--objective-summary-file` for its optional overview. All three authoring commands (`create`, `prompt`, `add-objectives`) accept `--objectives-json` or `--objectives-file` with an ordered array of `{ "instructions": "...", "title": "...", "summary": "...", "autoAdvance": true }` objects. An array can also contain a single item. `--auto-advance` / `--no-auto-advance` map each opted-in item to authoritative Run Queue membership (default off).
- `add-objectives` uses the same per-item `autoAdvance` field and `--auto-advance` / `--no-auto-advance` mapping.
- Every objective item on `create`, `prompt`, and `add-objectives` also takes optional `"agent"` and `"model"` (a model requires an agent), and `--objective-agent <id>` / `--objective-model <id>` set the default for items that name no `agent` of their own. Assign the agent on the objectives you are already creating rather than appending a second objective just to name one. `--objective-agent` is distinct from `--agent`, which records creation provenance (and, on `prompt`, the attaching agent).
- Each item carries `"instructions"` (required): the complete brief the executing agent receives, usually the LONG text. Optional `"summary"` is a short overview for people, usually the SHORT text, never sent to the agent: one to three prose paragraphs in Simplified Technical English style that open with the goal and close with the done-when sentence (about 120 words), with no headings or numbered steps. Omit it and Overlord writes one for long (280+ characters) agent-written objectives. With `--objective-instructions <text>` (or `--objective-instructions-file <path|->`), use `--objective-summary <text>` or `--objective-summary-file <path|->` (rejected with `--objectives-json`). The old names `--objective`, `--objective-description` and item keys `objective` / `description` are refused. A summary that looks swapped with its instructions (3x as long and 400+ characters, or a weaker signal) is stored and returns an `objective_fields_swapped` warning naming both fields; fix it with `update-objective`. Style issues come back as advisory `warnings` (`{ code, message, rule?, excerpt?, suggestion? }`, code `summary_style`, `summary_suppressed` or `objective_fields_swapped`) on the matching created objective; the text is stored as written.
- `update-objective --summary <text>` / `--summary-file <path|->` sets the summary (empty removes it; a likely swap returns the `objective_fields_swapped` warning); `--summary-request summarize|regenerate|retry` asks Overlord to write one (it cannot be combined with `--summary`). Agents may do both only on `draft` objectives (400 `summary_not_editable`). `retry` re-requests only a failed generation (409 `summary_not_failed`); instructions under 280 characters are not summarized (409 `summary_not_eligible`). If a person removed the summary, agent text is not stored (warning `summary_suppressed`) and summarize/regenerate are refused (409 `summary_suppressed`); only the person's Summarize in the app turns summaries back on. The response carries a top-level `warnings` array.
- Use `ovld protocol run-queue [--project-id <id|slug|name>|--objective-id <id>|--mission-id <id>] [--queue <id|name>]` to inspect live queues. Entry operations use `queue-objective --objective-id <id> [--queue <id|name>] [--after <queued-entry|objective>|--front|--position <rank>]`, `dequeue-objective --objective-id <id>`, and `reorder-run-queue --queue <id|name> --ordered-entries-json <json>`; they require `execution_request:create`. Queue-definition operations use `create-run-queue`, `update-run-queue`, `delete-run-queue`, and `reorder-project-run-queues`; they require `project:update` and therefore a full-scope token.
- `record-work` creates exactly one **completed** objective from a single `--objective` (or positional / an `objective` field in `--payload-json`) plus a `--summary` and optional `declaredPaths` — it does not take `--objectives-json`. See [record-work.md](record-work.md).

```bash
ovld protocol create --project-id <project-id> --agent <agent-identifier> --objectives-json '[{"instructions":"Capture follow-up work from this repository"}]'
```

```bash
# One call: a draft mission whose first objective is already assigned to Codex.
ovld protocol create --agent <agent-identifier> \
  --project-id <project-id> \
  --objectives-json '[{"instructions":"Implement the API","agent":"codex","model":"gpt-6.1-terra"},{"instructions":"Add CLI docs","agent":"claude"}]'
```

```bash
ovld protocol prompt --project-id <project-id> --agent <agent-identifier> --objectives-json '[{"instructions":"Implement feature X"}]'

# Read a single brief and its optional overview from files.
ovld protocol create --project-id <project-id> \
  --objective-instructions-file <brief-file> --objective-summary-file <overview-file>

# Read the ordered array of objective items from a file.
ovld protocol add-objectives --mission-id 1:899 --objectives-file <objectives-file>
```

```bash
ovld protocol add-objectives --mission-id 1:899 --objectives-json '[{"instructions":"Implement the API","autoAdvance":true},{"instructions":"Add CLI docs"}]'
```

```bash
ovld protocol update-objective --objective-id coo:756.k7xm --auto-advance
ovld protocol update-objective --objective-id coo:756.k7xm --resource checkout-key
ovld protocol update-objective --objective-id coo:756.k7xm \
  --instruction-text-file <brief-file> --summary-file <overview-file>
```

```bash
ovld protocol update-objective --objective-id coo:756.k7xm --summary-file - <<'EOF'
Add retry with backoff to the sync worker. ... The work is done when the retry test passes.
EOF
```

### Record Completed Work

Record already-finished chat work as a completed review mission in one call — no
`attach`/`deliver`. Creates a mission with one completed objective, records declared paths as
Declared evidence, lands it in review, and runs the Gemini delivery summary. An optional
`missionSummary` (or `--mission-summary-file`) writes the new mission's headline and summary
without a `baseContentRevision`.

```bash
ovld protocol record-work --project-id <project-id> --payload-file - <<'EOF'
{
  "objective": "Add a CSV export button to the reports page.",
  "summary": "Added a CSV export control and the serializer behind it.",
  "declaredPaths": ["src/reports/export.ts"]
}
EOF
```

The full submission format, including `declaredPaths` rules and the MCP equivalent, is in [record-work.md](record-work.md).

To inspect project resolution explicitly:

```bash
ovld protocol discover-project
ovld protocol discover-project --project-id <id-or-name>
ovld protocol discover-project --project-id "My Project"
ovld protocol discover-project --directory /path/to/repo
```

Use `--project-id` when the project ID or name is already known (names are unique per organization, matched case-insensitively). Use `--directory` to override cwd path matching; resource-directory matching automatically prefers the device the CLI is running on (its identity is sent as request headers). Set `OVERLORD_DEVICE_FINGERPRINT` to pin a stable execution-target identity across disposable containers that share one environment (AgentPod sets this). Set `OVERLORD_DEVICE_LABEL` to override the display name (defaults to hostname); alone it does not change the fingerprint.

## Creating Projects

Users and agents can create a project directly from the CLI. By default the current
working directory is registered as the new project's primary resource in the same
call (one-step setup); pass `--no-directory` to create a bare project.

```bash
# Create a project and link the current directory in one step
ovld protocol create-project --name "Acme Web"

# Link a specific directory
ovld protocol create-project --name "Acme Web" --directory /path/to/repo

# Create a bare project with no directory
ovld protocol create-project --name "Acme Web" --no-directory
```

`ovld create-project --name "<name>"` is the top-level convenience command; it accepts
only `--name`, `--directory`/`--no-directory`, and `--json`, and always creates the
project in your resolved workspace. When a directory is registered it also writes
`.overlord/project.json` so future cwd-based resolution finds the project.

`ovld protocol create-project --name "<name>"` is the parentless Protocol surface;
unlike the top-level command it does not link a local directory. Pass
`--workspace-id <id|slug|name>` to choose a workspace when you belong to more than one
(omitting it returns `workspace_selection_required` with your choices); optional
`--summary <text>` and `--slug <text>` are also accepted. There is no `--color`
flag on either surface.

### Resolving the project ID when you don't have one

When you need a project ID for a protocol command and the mission prompt did not supply one, resolve it in this order.

**Locally (CLI inside a shell on the user's machine):**

1. `--project-id` if explicitly provided.
2. Otherwise, run `ovld protocol discover-project` for the current working directory, then pass its returned id via `--project-id`.
3. If discovery returns nothing, read `.overlord/project.json` from the cwd (or any ancestor you have access to). Select the `projects[]` entry with `isPrimary: true` and pass its id via `--project-id`. If the array or primary entry is missing, treat the metadata as invalid and run `ovld doctor`; do not fall back to a top-level projection. To associate missions with a different linked project, pass that project's id explicitly.

**Over MCP (web agents and hosted tools, where the server cannot see the agent's cwd):**

1. `projectId` (hosted MCP) or `project_id` (local shim) if explicitly provided or found in the mission/context.
2. Read `.overlord/project.json` from the directory the user is accessing. Select the `projects[]` entry with `isPrimary: true` and pass its id as `projectId` / `project_id`.
3. As a last resort, try `workingDirectory` / `working_directory` resolution. If a device fingerprint is available, include `deviceFingerprint` / `device_fingerprint`.

A checkout may be linked to more than one project. Default mission association to the `isPrimary: true` project — that is whichever project most recently set this resource as primary. `ovld protocol discover-project` returns that project plus additive `linkedProjects`. Only ask the user which linked project to use when you need a different one than that default or the canonical primary entry is missing.

### Coordinate a bounded run

Use these commands from a coordinator chat. The example selects two objectives,
runs one at a time and stops to review the first. The preview reports the
assignments and queue effects. Use the run ID it returns after reviewing the scope.

```bash
ovld protocol mission-status --mission-id "$MISSION_ID"
ovld protocol mission-run --mission-id "$MISSION_ID" --action preview \
  --objectives-json '["coo:756.k7xm","coo:756.p4jt"]' \
  --reviews-json '["coo:756.k7xm"]' --parallelism 1
ovld protocol mission-run --mission-id "$MISSION_ID" --action start --run-id "$RUN_ID"
ovld protocol mission-status --mission-id "$MISSION_ID" --cursor "$CURSOR" --wait-ms 5000
ovld protocol mission-run --mission-id "$MISSION_ID" --action inspect --run-id "$RUN_ID"
ovld protocol load-context --objective-id coo:756.k7xm
ovld protocol list-deliveries --mission-id "$MISSION_ID"
# After review approval, use the stopped objective's UUID from the run plan.
ovld protocol mission-run --mission-id "$MISSION_ID" --action resume \
  --run-id "$RUN_ID" --approve-review "$REVIEW_OBJECTIVE_UUID"
```
