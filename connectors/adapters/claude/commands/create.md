---
description: Create a draft Overlord mission from the current conversation
argument-hint: <objective or raw flags>
disable-model-invocation: true
---

Create a draft Overlord mission from the user's request.


Use `$ARGUMENTS` as the input.
If the input contains flags such as `--title`, `--priority`, `--project-id`, `--assigned-to`, or `--for-human`, pass those flags through after `ovld protocol create --agent claude-code`.
If the flags omit project selection, resolve the intended project with `ovld protocol discover-project` and add `--project-id <project-id>`. For deliberate inbox capture, use `--unassigned-to-project` instead.
For plain text, resolve the intended project and save the worker brief to a file. Then run:
`ovld protocol create --project-id <project-id> --agent claude-code --objective-instructions-file <brief-file>`

When the user names an agent for the work, assign it on the objective itself — add `"agent":"<id>"` (and optional `"model"`) to the objectives item, or pass `--objective-agent <id>` / `--objective-model <id>`. Never create the mission and then append a second objective just to name an agent.

If no objective was provided, ask the user for one and stop.

After the command succeeds, report the new `MISSION_ID`.

