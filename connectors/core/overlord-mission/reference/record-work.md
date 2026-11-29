# Recording Completed Work (`record-work`)

Use `record-work` to log work that is **already finished** — for example, something you
just built for the user in a chat app — as a completed Overlord mission. It is the
after-the-fact equivalent of `create` + `attach` + `deliver`, collapsed into one call:

1. Creates a mission with a **single completed objective** matching the work done.
2. Records any paths you declare as the objective's Declared file evidence.
3. Lands the mission in the **review** column.
4. Runs the delivery through the **standard Gemini delivery summarizer**, so the result
   reads like any other delivered (in-review) mission.

There is **no agent session** — do not `attach`. Do not use this for in-progress work
(use `create`/`prompt` for that).

## Submission format (authoritative)

Submit **one JSON envelope** on stdin. This is the efficient, quoting-safe path and is
identical across the CLI (`--payload-file -`) and the hosted MCP tool
(`overlord_record_work`).

```jsonc
{
  "objective": "What was asked and what you did, phrased as a completed objective (1–3 sentences).",
  "summary": "Reviewer-facing narrative of what changed and why. This is what the PM reads first.",
  "title": "Optional mission title; defaults to a title derived from the objective.",
  "declaredPaths": ["src/widget.ts", "src/generated.ts"], // optional repository-relative paths
  "artifacts": [
    { "type": "next_steps", "label": "Next steps", "content": "…" } // optional
  ],
  "operationId": "rw-2026-11-18-parser-fix",              // optional; your retry identity
  "missionSummary": {                                     // optional
    "headline": "One sentence for people, at most 140 characters.",
    "summary": "Markdown, at most 1,200 characters: what the work provides, limits, what a person must do."
  }
}
```

### Field rules

- **`operationId`** (optional) — the retry identity of this submission. Send the same value
  when retrying after a timeout or lost response and Overlord returns the original mission
  instead of creating a second one; use a new value only for separate work. The CLI saves
  and reuses an attempt id for you (`--retry-operation <id>`, `--new-operation`); on MCP,
  choose it yourself before the first call. Without it, every call creates a new mission.

- **`objective`** (required) — the completed objective text. May also be passed as
  `--objective`/positional on the CLI; a flag always wins over the envelope.
- **`summary`** (required) — narrative, not a command list.
- **`title`** (optional) — omit to derive from the objective.
- **`declaredPaths`** (optional) — the files you know you changed for this work, as a
  JSON array of canonical repository-relative path strings (deleted files and both
  endpoints of a rename are valid). There is no native capture for record-work, so every
  path is recorded with Declared provenance and no resource. Absolute, traversing, and
  Overlord-managed paths are ignored with a bounded warning and never fail the record. A
  handful of representative paths is fine; do not infer the list from a shared-worktree
  status or diff. Explain the change in `summary`: there is no per-file explanation field,
  and the retired `changeRationales` / `changedFiles` inputs are rejected.
- **`artifacts`** (optional) — `next_steps`, `test_results`, `migration`, `note`, `url`,
  or `decision`.
- **`deliveryReport`** (optional) — you may include a `deliveryReport.agentReport`
  (`humanActions`, `tradeoffsMade`, `knownRisks`, `deferredWork`, `assumptions`) just as
  in `deliver`. Each `deferredWork` item is one recommended objective outside this
  mission. Be very concise. `title` names the work in an imperative phrase. `change`
  states only the specific change that is needed. `location` says where to find it in
  the code: the file, function, component, or command. `doneWhen` states the observable
  result in one sentence. Do not add instructions on how to do the work, background, or
  rationale. The operator turns the item into an objective or a mission as written, so it
  must read as a task, not as a note. All four fields are required (at most 80, 400, 200
  and 200 characters); a plain string item is rejected with `invalid_input`. Never list
  work already covered by this mission's future objectives, leftover slices of the
  current objective, or human implementation follow-up (those belong in `humanActions`).
  Use an empty array when nothing qualifies. It improves review visibility but never blocks the record.

- **`missionSummary`** (optional) — the new mission's headline and summary for people,
  written as in `deliver` (rules in the attach response; shapes in [mission-summary.md](mission-summary.md)). `headline`
  and `summary` go together. No `baseContentRevision` is needed: the mission is new, so
  there is nothing to conflict with. `closeItems` is accepted with the same rules, but a
  new mission has no earlier open items to close. Malformed input is rejected with
  `invalid_input` before anything is written; style issues come back as advisory
  warnings. Without it, Overlord writes the mission summary automatically. On the CLI,
  `--mission-summary-file <path|->` sends the same object and wins over the envelope field.

## CLI

Stream the envelope on stdin with a single-quoted heredoc (safe for backticks/`$vars`):

```bash
ovld protocol record-work --project-id <project-id> --payload-file - <<'EOF'
{
  "objective": "Add a CSV export button to the reports page.",
  "summary": "Added a CSV export control and the serializer behind it.",
  "declaredPaths": ["src/reports/export.ts", "src/reports/generated-schema.ts"]
}
EOF
```

- Pass the required `--project-id <id-or-name>`. Run `ovld protocol discover-project`
  first when the project is known only from the checkout.
- The command prints the new mission (and `MISSION_ID`); report it back to the user.
- Inline `--*-json` flags are capped (~8 KB) — prefer `--payload-file -` on stdin.

## Hosted MCP

Call `overlord_record_work` with the same fields as first-class arguments
(`projectId` **required** — hosted MCP never chooses a project implicitly):

```jsonc
{
  "projectId": "acme-web",
  "objective": "Add a CSV export button to the reports page.",
  "summary": "Added a CSV export control and the serializer behind it.",
  "declaredPaths": ["src/reports/export.ts", "src/reports/generated-schema.ts"]
}
```

The tool returns the created review-column mission and the `deliveryId` whose delivery
presentation is composing asynchronously. Nothing writes the mission headline and summary for
you: without `missionSummary`, the result's `instruction` says how to publish it once later
with `publish-delivery-summary` (no session key). The same `missionSummary` object is accepted as a
first-class argument.
