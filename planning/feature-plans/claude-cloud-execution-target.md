# Claude Code cloud as an execution target

**Status:** SHELVED 2026-12-11. The Virtual Target Queue Surface this plan builds on was removed from the contract (ADR 0145). Restart from the code that runs today. Original proposal kept below for reference.
**Contract impact:** minor (new adapter on the existing `virtual` target type, an implemented Virtual Target Queue Surface, a mission base-branch field, a launch-grant redemption path). Details in §10.
**Components:** database, REST backend (virtual target queue + new adapter), GitHub extension, protocol/CLI (grant redemption), MCP server, desktop, mobile, webapp.

## 1. Goal

A user taps **Run** on an objective in the mobile or desktop app and picks **Claude cloud** as the target, as they would pick their Mac. Overlord then:

1. makes sure the mission's branch exists on GitHub, cut from the mission's designated parent branch;
2. starts a Claude Code cloud session on that repo with the objective's context;
3. the session checks out the mission branch, works, pushes to it, and reports progress and delivery to Overlord;
4. every objective of the mission, whether run one after another or at the same time, lands on that one branch, which has one pull request.

No Mac needs to be awake for any of this.

## 2. What Claude Code offers today (checked against the docs, 2026-12-05)

| Need | What exists | Consequence |
| --- | --- | --- |
| Start a cloud session from a server | **Routine API trigger**: `POST https://api.anthropic.com/v1/claude_code/routines/{trig_id}/fire`, per-routine bearer token (`sk-ant-oat01-…`, shown once), body `{"text": "…"}` up to 65,536 chars. Returns `claude_code_session_id` and `claude_code_session_url`. ([routines-fire](https://platform.claude.com/docs/en/api/claude-code/routines-fire), [routines](https://code.claude.com/docs/en/routines.md)) | The backend can launch without any local CLI. Repo, environment and base prompt are fixed in the saved routine, so the routine is **per repository**; only `text` varies per run. |
| Limits | 30 fires per hour per routine, 100 API fires per hour per account. Pro, Max, Ultra, Team and Enterprise plans. The endpoint is labelled experimental and "not part of the Claude Platform API surface". | Fine for human-paced runs, not for bulk fan-out. Overlord must show a clear error on a 429 and must not retry in a loop. |
| Choose the starting and target branch | Routines start from the default branch "unless the prompt says otherwise" and push to `claude/…` "unless your prompt directs it to push to another branch". Pushes are limited only by GitHub branch protection or rulesets. | The branch is chosen **in the prompt**. Overlord should create the branch itself beforehand (§5), so the prompt only has to say "check out X and push to X". |
| Status, transcript, webhook | None. The fire call does not wait, and the routine token cannot read anything. | All progress has to come from the agent reporting to Overlord. The session URL is the only handle Overlord gets. |
| Environment variables, setup script, network | Set per cloud environment in the claude.ai UI (no API). Setup scripts are Bash and run before Claude starts. "Limited" network access allows custom domains to be added. | One-time manual setup per environment (§7). Environment variables are readable by anyone who uses the environment, so **no long-lived Overlord token goes there**. |
| MCP in cloud sessions | The repo's `.mcp.json` carries over, but the docs steer cloud sessions toward claude.ai **connectors**. Whether `${VAR}` header expansion works in the cloud is not documented. | Prefer the hosted Overlord MCP as a claude.ai connector (§6). |
| Bring work back locally | `claude --teleport <session-id>`, or simply pull the mission branch. | The mission branch on GitHub is the hand-off point. Local targets can pick it up through the existing branch-checkout resolution. |

**Alternatives considered:**
- **A local runner running `claude --cloud`.** It works today with no Anthropic API, but it needs the Mac to be awake, and the branch comes from whatever is checked out locally. It is only worth having as a fallback.
- **Claude Managed Agents.** This runs on the Claude API with API-key billing and a fine-grained GitHub PAT, and it returns a full event stream. It is a different product from "Claude's cloud environment" and is not what was asked for, but it is the path to use if routine limits or the experimental status become a problem. The adapter design below keeps that swap cheap.

## 3. Where this fits in Overlord

The contract already defines what this needs: a **`virtual` execution target** served by a gateway (`architecture.md` → "Virtual Gateway → REST (Virtual Target Queue Surface)"). The `execution_targets.type` value `virtual`, `execution_request_snapshots`, `execution_request_grants` and `execution_request_observations` are already in the schema (migration `20260712000000_virtual_execution_targets.sql`). The `/api/virtual-targets/v1/*` routes are described in prose but **not implemented**; they are absent from `contract/api/openapi.yaml` and from `backend/`.

Proposal:

- A Claude cloud target is a `virtual` execution target with adapter key `claude-code-routine`, one per workspace (or per user, see §11).
- The gateway is an **in-process adapter in the backend**. It uses the same claim, progress, launched and failed operations an external gateway would, as service calls rather than HTTP. That makes this feature the first real consumer of the virtual target surface and keeps the boundary rule intact: Overlord owns the queue and status transitions, and the adapter reports what it observed.
- The runner never sees these requests (`resolveWorkingDirectory` never runs on a virtual claim), as the contract already requires.

## 4. Launch flow

```
Mobile/Desktop "Run" (target = Claude cloud)
  → POST launch → execution_requests row (queued) + immutable snapshot
  → claude-code-routine adapter claims it
      1. resolve repo: project resource → linked GitHub repo (ext_github project link)
      2. resolve parent branch: mission.base_branch ?? project default branch
      3. plan the mission branch with the shared planner, using remote refs (GitHub API list-refs)
      4. create the branch on GitHub from the parent if it is missing (GitHub App installation token)
      5. POST branch-prepared → missions.active_branch (same endpoint the runner uses)
      6. mint a request-scoped launch grant (execution_request_grants)
      7. fire the project's routine with the rendered text (§6)
      8. record launched + providerSession {kind: 'claude_cloud', sessionId, sessionUrl}
  → cloud session starts → agent attaches to Overlord → objective "executing"
  → agent reports progress (record-work / update) → delivers → objective delivered
  → after the first push, the adapter opens or refreshes the mission's draft PR
```

Steps 1–5 run before anything is spent at Anthropic, so a missing repo link, missing GitHub App install or an unknown parent branch fail fast with a typed `VirtualTargetFailureV1`.

## 5. Branch model

- **Mission parent branch.** Add `missions.base_branch` (nullable). It is chosen at mission creation or in the mission panel and defaults to the linked repo's default branch. The planner already takes a `base` input (`backend/branch-planning.ts`); for virtual targets that input comes from this field instead of the local checkout.
- **Mission branch.** Uses the same `<mission-title-slug>-<sequence>` name and cycle rules as today, pinned by `contract/branch-planning-vectors.json`. It is recorded in `missions.active_branch`, so local and cloud runs of one mission share a branch. If you run objective 1 in the cloud and objective 2 on your Mac, both land on the same branch, and the Mac pulls it first.
- **Sequential objectives.** Each new session runs `git fetch origin <branch> && git checkout <branch>` and starts from the latest pushed state. That holds as long as each session pushes before it delivers, so the delivery instructions must require a push and Overlord should verify it (§8).
- **Concurrent objectives.** Two VMs pushing to one branch will race. The prompt requires `git pull --rebase origin <branch>` before every push, and a rebase conflict is reported as a blocked objective rather than force-pushed. The existing per-objective isolation (`<mission branch>-<objective key>`) is **not** used for cloud runs, because you want one branch and one PR. Recommendation: allow concurrency on the cloud target only when the mission has `allowParallelObjectives` on, as today.
- **Pull request.** `createMissionGitHubPullRequest` already opens a PR from `active_branch`, but it bases it on `link.default_branch`. Change the base to `missions.base_branch ?? default_branch`. The adapter opens a **draft** PR the first time the branch is ahead of its parent and leaves it alone after that, so there is one PR per mission.
- **Protection.** Overlord must never target the parent branch itself. The adapter refuses to launch if the planned mission branch equals the base branch.

## 6. How the cloud agent talks to Overlord

The fire `text` is the only per-run input. It carries the mission and objective IDs, the branch instructions, and a one-time grant. It does not carry the full context, because attach returns that, as it does locally today (coo:1294).

**Option A: hosted Overlord MCP as a claude.ai connector (recommended).** The user adds the Overlord connector once in claude.ai, using the existing hosted MCP OAuth flow. Cloud sessions then have `overlord_attach_session`, `overlord_record_work`, `overlord_deliver_session` and the rest, authenticated as that user, with no token anywhere in the environment. The text tells the agent to attach with the mission and objective IDs plus the grant ID, and the grant binds the session to this execution request. **To verify in the spike:** that account connectors are available inside routine-fired sessions.

**Option B: `ovld` CLI plus grant exchange (fallback).** The environment's setup script runs `npm i -g` for the Overlord CLI, and the environment sets only `OVERLORD_BACKEND_URL`. The text contains an opaque, short-lived, single-use grant. `ovld protocol attach --grant <id>` exchanges it (`…/grants/:id/exchange`) for a request-scoped `mission_lifecycle` token held in memory or under `$TMPDIR`. This reuses the contract's grant design. The grant is visible in the transcript, which is acceptable only because it is single-use, expires within minutes, and is bound to one request.

Either way, **progress is agent-pushed**: attach makes the objective `executing`, record-work and update calls stream progress, and delivery completes the objective. That is the same protocol local sessions use, so the mobile and desktop mission views need no new rendering beyond a "Open in Claude" link from `providerSession.sessionUrl`.

## 7. One-time setup per project

1. Link the project to its GitHub repo; the existing GitHub extension already does this. The Claude GitHub App must also be installed on the repo, which is separate from Overlord's own App.
2. In claude.ai, create a cloud environment for Overlord:
   - network: Limited, plus the Overlord backend domain (Option B only);
   - setup script: install `ovld` (Option B only);
   - environment variables: `OVERLORD_BACKEND_URL` only.
3. In claude.ai, create a routine for the repo, using that environment and a fixed base prompt ("You are running an Overlord objective. Follow the instructions in the run text exactly."), and add an API trigger.
4. Paste the trigger ID and token into Overlord project settings. Store them through the existing **Account Connections credential surface** (encrypted, never returned to clients).
5. Option A only: add the Overlord connector in claude.ai.

Steps 2–3 cannot be automated because there is no documented API. Overlord should offer a guided checklist with a "Test fire" button that launches a no-op objective and waits for the attach.

## 8. Lifecycle and failure handling

| Event | Overlord state |
| --- | --- |
| Fire returns 2xx | request `launched`; objective `launching`; store session URL |
| Agent attaches with the grant | objective `executing` |
| No attach within N minutes (default 10) | request observation `attach_timeout`; objective back to ready with an error naming the session URL. Never re-fire automatically, because the session may still be running. |
| Fire returns 429 or 5xx | typed failure, `retryable` set per status; existing retry policy decides |
| Deliver without a push | delivery accepted but flagged: the adapter compares the branch head on GitHub before and after, and records a warning observation if it did not move |
| Heartbeat stops after attach | existing stale-session handling. There is no way to stop a cloud session from Overlord, so "Stop" opens the session URL. |

## 9. Client changes

- **Target picker.** The Run sheet on mobile and desktop lists virtual targets next to local ones, with a cloud badge and a disabled state with a reason, for example "Routine not configured for this project" or "Project not linked to GitHub".
- **Mission panel.** Add a parent-branch selector (reads remote branches through the GitHub extension), the mission branch, the PR link, and per-objective "Open in Claude" links.
- **No new realtime machinery.** Status flows through existing objective and session change events.

## 10. Contract impact: minor

| Area | Change | Effect on other modules |
| --- | --- | --- |
| `architecture.md` Runner and REST layers, Virtual Target Queue Surface | Implement the `/api/virtual-targets/v1/*` operations; allow an in-process adapter as a gateway principal | Runner: none, since it already ignores virtual targets. External gateways (none exist yet): gain a working surface. |
| `extension-points.yaml` / `conformance.md` | Register adapter key `claude-code-routine` and its capabilities (`remoteBranchPreparation`, `noStatusReadback`) | Desktop and mobile read capabilities to render the picker. |
| `data/README.md` + migrations (Postgres and SQLite) | `missions.base_branch`; a provider-session kind `claude_cloud`; routine credential storage through account connections | Branch planner input; `createMissionGitHubPullRequest` base changes. Existing rows default to null, which keeps current behaviour. |
| `protocol.md` / `protocol-commands.yaml` | `attach` accepts `--grant` (CLI) or `grantId` (MCP), redeeming a request-scoped grant | Connectors and the MCP server gain one optional parameter, so this is additive. |
| `branch-planning-vectors.json` | Vectors for planning against remote refs with an explicit base | Both planner copies (backend and runner) must pass. |
| `api/openapi.yaml` | New launch target option, mission `baseBranch`, project routine settings | Generated types are regenerated; mobile and webapp consume them. |

## 11. Open questions for a spike (do these first, about 1–2 days)

1. Fire a routine with a hand-written prompt that checks out an existing non-`claude/` branch and pushes to it. Confirm that it starts from that branch and pushes there.
2. Confirm that a claude.ai connector (the hosted Overlord MCP) is usable inside a routine-fired session. This decides between Option A and Option B.
3. Check whether a routine can be shared by a Team or Enterprise organization, or is per user. This decides whether the target is per workspace or per user, and whose rate limit is spent.
4. Edition: the cloud VM must reach the Overlord backend. That works for Overlord Cloud. For Overlord Local it needs a public tunnel, so the feature should probably be **Overlord Cloud only** at first.
5. Measure attach latency from fire to first attach, to set the attach timeout.

## 12. Rough work breakdown

1. Spike (§11).
2. Virtual Target Queue Surface in the backend, contract first (routes, OpenAPI, tests). This is the biggest piece and is reusable by AgentPod and other gateways later.
3. `claude-code-routine` adapter: claim, GitHub branch preparation, grant, fire, observations.
4. `missions.base_branch`, planner remote-refs mode with vectors, PR base fix, auto draft PR.
5. Grant redemption on attach (CLI and MCP).
6. Project settings: routine credentials and setup checklist with test fire.
7. Desktop and mobile: target picker, parent-branch selector, session links.
