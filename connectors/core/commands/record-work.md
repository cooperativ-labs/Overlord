---
description: Record completed chat work as an Overlord mission in review
---

Record the work already completed in this chat as a mission in review with one completed objective and a delivery summary. For work in progress, use the Overlord prompt command. If {{arguments}} contains extra context, weave it into the summary.

Resolve the intended project with `ovld protocol discover-project`. Run `ovld protocol record-work --project-id <project_id> --agent {{agent}} --payload-file -` and stream one JSON object on stdin via a single-quoted heredoc:

```json
{
  "objective": "What was asked and what you did, in one to three sentences.",
  "summary": "A reviewer-facing account of what changed and why."
}
```

Include any applicable optional fields:

- `title` for the mission.
- `declaredPaths` for known repository-relative changed paths. Include deleted files and both rename endpoints when applicable. Use paths you know this work changed from your own edits.
- `artifacts` for `next_steps`, `test_results`, `decision`, `note`, or `url` entries.
- `missionSummary` with a `headline` of at most 140 characters and a Markdown `summary` of at most 1,200 characters. Without it, use the publication instruction in the response.

See `skills/overlord-mission/reference/record-work.md` for the submission format. Report the new mission ID. The command records work without opening a session.
