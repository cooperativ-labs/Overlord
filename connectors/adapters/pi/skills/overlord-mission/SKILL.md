---
name: overlord-mission
description: Use for chat-started Overlord work, when the user refers to an Overlord mission, ticket or objective and asks to create, find, inspect, coordinate, discuss, connect or attach. Not needed in a session that Overlord launched, where the attach response carries the instructions.
---

<!-- @connector-core -->

## PI Adapter Notes

- Agent identifier: `pi` for `ovld protocol create` and `ovld protocol prompt`.
- Model selection: pass PI provider-qualified model IDs with `--model <provider/id>` and thinking separately with `--thinking <off|minimal|low|medium|high|xhigh|max>`.
- Follow-up capture: the installed PI extension records ordinary user input as `UserPromptSubmit` after the launch-injected turn. Do not manually publish `user_follow_up` unless the extension is unavailable.
- Native resume: the PI extension reports its native session ID; Overlord review can reopen it with `pi --session <id>`.
- PI does not expose a native permission-request event. Do not claim permission activity is captured automatically.
- Authentication: use PI's provider login or API-key configuration for models, and shared `ovld auth` credentials, Overlord-launched environment variables, or `Overlord_USER_TOKEN` / `OVLD_USER_TOKEN` for protocol calls.

## PI Command Mapping

- Create draft mission: `ovld protocol create --project-id <project-id> --agent pi --objectives-json '[{"instructions":"..."}]'`
- Create and execute immediately: `ovld protocol prompt --project-id <project-id> --agent pi --objectives-json '[{"instructions":"..."}]'`
- Load context without a session: `ovld protocol load-context --mission-id <mission_id>`
- Attach for execution: `ovld protocol attach --mission-id <mission_id>`
- Resume delivered work for follow-up execution: `ovld protocol resume-follow-up --mission-id <mission_id>`
