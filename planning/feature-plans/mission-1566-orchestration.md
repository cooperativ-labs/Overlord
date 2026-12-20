# Mission coo:1566 — Agent ecosystem change review: orchestration

Contract impact: none (this file is a plan; each objective declares its own impact in its commit).

Branch: `claude/project-thread-71pzb2` (all objectives land here; one PR).

## Execution split

| Objective | Title | Executor |
| --- | --- | --- |
| 6a1z | Review AI changelogs | complete |
| fps6 | Claude mcp_tool hooks fail open (`onFailure: continue`) | cloud (priority) |
| skgs | Antigravity matcher for `write_file` / `edit_file` | cloud code change (priority); live agy capture needs the Mac |
| mvd8 | MCP skill delivery / Claude events assessment (design only) | cloud |
| zqmz | Claude Interrupt hook → session-interrupted signal | cloud (Latch live parts need the Mac) |
| w64e | Protect Claude launch prompts from list flags | cloud |
| eefn | Keep wake alerts out of user directives | cloud |
| gy9d | Fit inbox waits to headless/cloud limits | cloud |
| 24jp | Claude inline concurrency limit | cloud |
| ey4s | One-time delivery reminder prototype | cloud |
| e1yh | MCP permission defaults in Claude agent setup | cloud |
| h409, frdh, 87zv, keqn | Codex objectives | Macbook Pro (Codex, Latch) |

## Order

1. fps6, skgs (breakages flagged by 6a1z).
2. Remaining Claude objectives, smallest blast radius first: w64e, 24jp, gy9d, e1yh, eefn, zqmz, mvd8, ey4s.
3. Codex objectives on the Mac once the local checkout is on this branch.
