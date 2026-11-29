Create a new Overlord mission and attach immediately for execution.

Use the text after `/prompt` as the objective unless raw flags are present.

If the input contains flags such as `--title`, `--priority`, `--project-id`, `--assigned-to`, or `--for-human`, pass those flags through after:
`ovld protocol prompt --agent cursor`
If the flags omit project selection, resolve the intended project with `ovld protocol discover-project` and add `--project-id <project-id>`.

For plain text, resolve the intended project and save the worker brief to a file. Then run:
`ovld protocol prompt --project-id <project-id> --agent cursor --objective-instructions-file <brief-file>`

If no objective was provided, ask the user for one and stop.

After the command succeeds, report the new `MISSION_ID` and `SESSION_KEY`.
