---
name: overlord-mission
description: Use for chat-started Overlord work, when the user refers to an Overlord mission, ticket or objective and asks to create, find, inspect, coordinate, discuss, connect or attach. Not needed in a session that Overlord launched, where the attach response carries the instructions.
---

<!-- @connector-core -->

## Antigravity Adapter Notes

- Agent identifier: `antigravity` for `ovld protocol create` and `ovld protocol prompt`.
- Follow-up capture: Antigravity's documented hooks do not expose the submitted prompt, so this adapter does not claim automatic `user_follow_up` capture. Publish follow-up activity through the normal mission workflow when needed.
- Permission capture: no decision hook is registered until Antigravity's documented `PreToolUse` response dialect is implemented through the channel-scoped agent-session runtime. Never manufacture an `allow` response as a failure fallback.
- Model selection: do not pass `--model` or an effort/thinking flag. Antigravity manages model selection internally; the launch prompt only carries mission/objective context.
- MCP bridge: the installed `overlord` MCP server exposes the hosted-compatible `overlord_*` mission tool catalog backed by `ovld protocol`.
- Slash commands: each file under `skills/` (this skill plus `attach`, `connect`, `load`, `create`, `prompt`, `discuss-objective`, `add-objectives`, `record-work`, `spawn`) is auto-registered by Antigravity as a `/<name>` command.
- Authentication: use shared `ovld auth` credentials, Overlord-launched environment variables, or `Overlord_USER_TOKEN` / `OVLD_USER_TOKEN`.
- Do not create or rely on a repository-local `AGENTS.md` for Overlord itself.

## Antigravity Command Mapping

- Create draft mission: `/create` or `ovld protocol create --project-id <project-id> --agent antigravity --objectives-json '[{"instructions":"..."}]'`
- Create and execute immediately: `/prompt` or `ovld protocol prompt --project-id <project-id> --agent antigravity --objectives-json '[{"instructions":"..."}]'`
- Load context without a session: `/load` or `ovld protocol load-context --mission-id <mission_id>`
- Submit a draft objective for discussion: `/discuss-objective` or `ovld protocol discuss-objective --mission-id <mission_id>`
- Connect this session: `/connect` or `ovld protocol connect --mission-id <mission_id>`
- Attach for execution: `/attach` or `ovld protocol attach --mission-id <mission_id>`
- Resume delivered work for follow-up execution: `ovld protocol resume-follow-up --mission-id <mission_id>`
- Add ordered follow-up objectives: `/add-objectives` or `ovld protocol add-objectives --mission-id <mission_id> --objectives-json '[{"instructions":"..."}]'`
- Record completed work as a follow-up mission: `/record-work` or `ovld protocol record-work --project-id <project-id> --agent antigravity --objective "<completed work>" --summary "<delivery summary>"`
