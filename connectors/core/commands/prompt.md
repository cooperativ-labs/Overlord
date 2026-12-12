---
description: Create an Overlord mission and attach immediately for execution
---

Use {{arguments}} as the objective or as explicit protocol flags. If no objective was provided, ask for one and stop. Resolve the intended project with `ovld protocol discover-project` when the user has not supplied `--project-id`.

For plain text, save the worker brief to a file and run:

`ovld protocol prompt --project-id <project_id> --agent {{agent}} --objective-instructions-file <brief_file>`

For explicit flags, use `ovld protocol prompt --agent {{agent}}` with supported options such as `--title`, `--project-id`, and `--assigned-to`. Check the CLI help for other flags.

When the user names an execution agent, use `--objective-agent <id>` and optionally `--objective-model <id>`, or set `agent` and optional `model` on each objective item. Report the mission ID and follow the returned instructions for the attached session.
