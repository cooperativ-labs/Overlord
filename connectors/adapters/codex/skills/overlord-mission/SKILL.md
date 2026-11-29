---
name: overlord-mission
description: Use for chat-started Overlord work, when the user refers to an Overlord mission, ticket or objective and asks to create, find, inspect, coordinate, discuss, connect or attach. Not needed in a session that Overlord launched, where the attach response carries the instructions.
---

<!-- @connector-core -->

## Codex Adapter Notes

- Agent identifier: `codex` for `ovld protocol create` and `ovld protocol prompt`.
- Follow-up capture: the installed `UserPromptSubmit` hook records ordinary post-delivery user messages. Do not manually publish `user_follow_up` unless the hook is unavailable.
- Permission capture: the installed `PermissionRequest` hook publishes permission activity through `ovld protocol`.
- Native resume: the follow-up hook reports Codex thread/session IDs from `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, or rollout files under `~/.codex/sessions`.
- MCP bridge: the installed `overlord` MCP server exposes the hosted-compatible `overlord_*` mission tool catalog backed by `ovld protocol`.
- Authentication: use shared `ovld auth` credentials, Overlord-launched environment variables, or `Overlord_USER_TOKEN` / `OVLD_USER_TOKEN`.
- Do not create or rely on a repository-local `AGENTS.md` for Overlord itself.

### Coordinating from chat

Use the installed Overlord MCP bridge or the matching `ovld protocol` commands to coordinate. Carry the mission ID, run ID and cursor into a new chat to resume monitoring. Use `resume-follow-up` only for a worker reopening delivered work.

## Codex Command Mapping

- Create draft mission: `ovld protocol create --project-id <project-id> --agent codex --objectives-json '[{"instructions":"..."}]'`
- Create and execute immediately: `ovld protocol prompt --project-id <project-id> --agent codex --objectives-json '[{"instructions":"..."}]'`
- Load context without a session: `ovld protocol load-context --mission-id <mission_id>`
- Submit a draft objective for discussion: `ovld protocol discuss-objective --mission-id <mission_id>`
- Connect this session: `ovld protocol connect --mission-id <mission_id>`
- Attach for execution: `ovld protocol attach --mission-id <mission_id>`
- Resume delivered work for follow-up execution: `ovld protocol resume-follow-up --mission-id <mission_id>`
- Add ordered follow-up objectives: `ovld protocol add-objectives --mission-id <mission_id> --objectives-json '[{"instructions":"..."}]'`
