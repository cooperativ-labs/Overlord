# MCP skills and MCP events: assessment and revisit triggers

Objective coo:1566.mvd8, 20 December 2026. Design only. No production code changes.

**Contract impact (this document): none.** It changes no interface. The one viable follow-up
(serving Overlord skills from the hosted gateway) would be **minor** with an ADR, because it adds a
negotiated MCP extension and new resources to the hosted MCP surface. MCP events would be **minor**
too if ever built, and stay deferred.

Baseline: `planning/research/claude-code-2.1.353-orchestration-impact.md` section 5 (coo:1568.g5w8),
ADRs 0177, 0180, 0186, 0188, 0189, and the coordinator alert work in coo:1539 and coo:1561. Sources read
on 20 December 2026: the Claude Code changelog (2.1.347, 2.1.349, 2.1.352, 2.1.353) and
`code.claude.com/docs/en/mcp` ("Subscribe to events from an MCP server", "Use skills from MCP
servers"). `modelcontextprotocol.io` was not reachable from this session, so the Skills extension
(SEP-2640) is described from search excerpts and Claude Code's docs only. Its wire details must be read
from the spec before any build.

## Affected components (if the viable work proceeds)

| Component (contract id)                                             | Why                                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| MCP Layer (hosted gateway, `mcp/dispatch.ts`)                       | Would declare the Skills extension and serve `skills/list`, `skills/get` and `skill://` resources |
| Connector Layer (`connectors/core/overlord-mission`, Claude plugin) | Source of the skill text; versioned by `connectors/VERSION`                                       |
| CLI connector rendering (`cli/src/connector-core-render.ts`)        | Already renders the plugin copy; a hosted copy must come from the same source                     |
| Protocol / mailbox (ADRs 0177, 0186, 0188, 0189)                    | Unchanged. Inbox polling, cursor replay and Latch wake admission stay the delivery path           |

## Decision 1: MCP events as a coordinator alert path. **No-go, deferred.**

Overlord delivers coordinator mail through the inbox (cursor reads and `--wait-for`), owner wakes
(Latch queue, Claude cloud `claude -p --cloud`), and hooks. Events would only be a faster hint. Every
requirement below fails for at least one Overlord coordinator host today.

| Requirement (docs, 2026-12-20)                                                                                    | Overlord today                                                                                                                                   | Blocks          |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| Server on MCP revision **2026-07-28** with events                                                                 | Hosted gateway answers **2025-11-25** (`MCP_PROTOCOL_VERSION`, `mcp/dispatch.ts`) and returns `-32601` for unknown methods such as `events/list` | All hosts       |
| Server added directly (`claude mcp add`, `.mcp.json`). "claude.ai connectors aren't supported yet"                | The hosted gateway is commonly a claude.ai connector, including for Claude cloud coordinators                                                    | Connector users |
| "A local, interactive terminal session with Code Mode off"                                                        | Claude cloud coordinators and `claude -p` runs are excluded                                                                                      | Cloud, headless |
| claude.ai sign-in on Pro, Max or Ultra. No LLM gateway, feature-flag fetching on, a model that supports auto mode | Team/Enterprise, API-key, Bedrock and gateway users are excluded                                                                                 | Many accounts   |
| Opt-in `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1` at start                                                           | `ovld launch` sets nothing; Latch sessions start without it                                                                                      | All launches    |
| Not in `bypassPermissions` or `dontAsk`. The person approves each subscription prompt                             | Unattended coordinators cannot approve. Overlord must never auto-approve                                                                         | Unattended runs |
| Exiting or `/clear` ends a subscription                                                                           | No replay of missed events. The inbox would still be required                                                                                    | Reliability     |

**Conflicting duration documentation.** Changelog 2.1.352: "MCP subscriptions no longer end after 30
minutes" (Remote Control, VS Code, Desktop). The docs read the same day still say "If Remote Control is
on when you subscribe, the subscription ends after 30 minutes at most" and still require a terminal
session. The docs also give v2.1.345 as the minimum while the changelog introduces events in 2.1.349.
Treat both duration and version floor as unsettled until a live probe on the target host.

**What we keep regardless:** inbox polling and `--wait-for` (ADR 0177, 0190), cursor replay and
acknowledgement, Latch wake admission and its dedup by operation id (ADR 0189), Claude cloud wakes
(ADR 0180), the no-worker-text rule for alerts (ADR 0188). An event, if ever added, is only a hint to
read the inbox, never the message itself.

### Reopen when (all of the first group, then the second)

1. Events leave beta in Claude Code, **or** the hosted gateway moves to 2026-07-28 for an independent
   reason (for example the Skills extension below or another required feature).
2. claude.ai connectors gain event support, **or** a coordinator host we care about adds the server
   directly (Latch-hosted local Claude is the likeliest).
3. Then a **live proof on the target host**: subscription survives at least 60 minutes idle, survives
   a gateway reconnect, and needs no per-subscription human approval in that host's permission mode.

### Requirements to carry into any future design (outline only)

- **Auth:** the subscription is authorized by the connector's OAuth identity plus server-side
  ownership of the orchestration (ADR 0186). The private coordinator key never travels in a
  subscription parameter or an event payload. A revoked or closed coordination ends delivery.
- **Session isolation:** one topic per orchestration and recipient. A worker's subscription sees only
  its own request's mail. Another member's or another workspace's subscription sees nothing, and an
  unknown topic is indistinguishable from an empty one.
- **Dedup:** events carry only `{orchestrationId, sequence}` (or a message id). The client may receive
  a duplicate or miss one, so the inbox cursor stays the source of truth. A Latch wake and an event for
  the same message must not produce two model turns: share the existing wake admission key.

### Codex and Antigravity, briefly

- **Codex:** no MCP events. Native app-server enqueue accepts duplicate input (coo:1566.frdh,
  coo:1567.dn2s), so Overlord admission and dedup stay mandatory. App-server `thread/start` dynamic
  tools (0.179) are scoped to one thread and are not shown to persist across reconnects. Do not build
  on them for alerts. Latch queueing remains the route.
- **Antigravity:** no MCP events. App-only sidecars could poll the inbox, but they are not available
  in agy CLI and are unverified for Overlord. No action.

## Decision 2: serve Overlord skills over MCP. **Conditional go, spike first.**

Claude Code docs: "With Skills over MCP, a server can provide skills alongside its tools. This works
for claude.ai connectors, servers you add, and servers from plugins." Skills from MCP servers went GA in
2.1.353. A skill's name is `<server>:<skill>`.

### Why it is worth checking

A Claude cloud or claude.ai session that uses the hosted connector without the plugin (as this
orchestration session does) gets no `overlord-mission` guidance today. The plugin is the only skill
carrier. A hosted skill would reach those sessions with no install.

### What is known

| Topic           | Fact (docs)                                                                                                                                                                                                                                                  | Consequence for Overlord                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wire format     | Skills extension (SEP-2640): server declares the resources capability and `io.modelcontextprotocol/skills`, implements `skills/list` and `skills/get`; files are resources (conventionally `skill://`) with a SHA-256 digest and size per file               | Gateway serves resources already (widgets). **Unverified:** whether the extension is negotiated on a 2025-11-25 server or needs the 2026-07-28 `server/discover` |
| Client versions | MCP skills need Claude Code 2.1.331+; connector skills 2.1.347+                                                                                                                                                                                              | Below our Claude `versionRange` floor (2.1.328) for some users: skill simply absent                                                                              |
| Accounts        | On for Pro/Max/Ultra and API keys. Off for Team/Enterprise until an Owner enables "Skills over MCP", and on by default from **21 January 2027**. Off with custom `ANTHROPIC_BASE_URL`, `apiKeyHelper`, `ANTHROPIC_AUTH_TOKEN`, HIPAA, and ZDR cloud sessions | The plugin remains required for many users. A hosted skill is additive only                                                                                      |
| Hosts           | Terminal, VS Code, local Desktop, and cloud sessions at claude.ai/code                                                                                                                                                                                       | Covers the cloud coordinator gap                                                                                                                                 |
| Features        | No `allowed-tools` and no `!` commands in MCP skills; 100 skills per server; scanned skills ≤16 MiB and 512 files; no archives                                                                                                                               | `overlord-mission` uses neither feature, is ~128 KB with 8 reference files: fits                                                                                 |
| Approval        | Auto mode: classifier decides. Manual/acceptEdits: prompt, "Allow this version" until files change                                                                                                                                                           | Every skill release re-prompts manual-mode users                                                                                                                 |
| Scanning        | Anthropic scans skills from some connectors (custom connectors in Enterprise with scanning on); a failing version is blocked                                                                                                                                 | Releases need a scan-safe bundle; a scan delay can hold a new version                                                                                            |
| Duplicates      | "Put each skill in either the plugin or the server, because a skill in both can appear twice" (`my-plugin:pdf` and `docs:pdf`)                                                                                                                               | Plugin skill `overlord:overlord-mission` plus connector skill `<connector name>:overlord-mission` would both appear for plugin users                             |

### Versioning against `connectors/VERSION`

- The hosted skill must be rendered from `connectors/core/overlord-mission` at the same
  `connectors/VERSION` as the plugin, by the same renderer, so text cannot drift. Its revision is the
  connectors version plus the file-digest manifest.
- The hosted gateway and a user's installed plugin are released separately, so they can differ. The
  hosted copy must be the **MCP variant** (tool names, not `ovld` commands), because a session without
  the plugin usually has no CLI. That variant does not exist yet: `reference/mcp.md` covers part of it.
- A version bump that changes skill files re-triggers "Allow this version" prompts and, for scanned
  connectors, a new scan. Bundle skill changes with connector releases, not every patch.

### Duplicate plugin handling (open question for the spike)

The server cannot see whether the plugin is installed. Options to test, in order of preference:

1. Serve the skill under a distinct name with a description scoped to "no Overlord plugin or CLI in
   this session", and narrow the plugin skill's description to sessions with the plugin. Two entries
   remain visible, but only one matches a given session.
2. Serve the skill only to clients whose `clientInfo` identifies a host without plugins (claude.ai
   web). Fragile: clientInfo is not an authorization signal and may change.
3. Drop the plugin skill and rely on MCP only. Rejected now: Team/Enterprise and gateway users would
   lose the skill.

### Go/no-go

- **Go for a spike** (below). Adoption is **no-go until** the spike shows: the extension negotiates on
  our revision (or the 2026-07-28 move is planned), a cloud session lists and loads the skill, and a
  duplicate-handling option keeps one effective match per session.
- Local plugin MCP server (`overlord-mcp.mjs`) serving skills: **no-go**. The plugin already ships the
  skill; serving it twice from the same install guarantees a duplicate.

## Proposed objectives (viable work only)

1. **Spike: hosted Overlord skill over MCP.** Read SEP-2640. Implement `skills/list`, `skills/get` and
   `skill://` resources behind a staging flag on the hosted gateway, serving an MCP-variant render of
   `overlord-mission` at `connectors/VERSION`. Verify on Claude Code 2.1.353 in a terminal with the
   server added directly, as a claude.ai connector, and in a claude.ai/code cloud session; with and
   without the plugin. Record whether the extension negotiates on 2025-11-25, approval prompts per
   permission mode, and how duplicates appear. Contract impact if adopted: minor, with an ADR. Done when
   a fixture records each host's result and the plan picks a duplicate-handling option.
2. **MCP variant of the `overlord-mission` skill.** Render a variant that uses MCP tool names only, from
   the same source and version as the plugin copy, and test that both renders stay in sync. Contract
   impact: none until served. Depends on 1 confirming value.

MCP events: no objective. Revisit on the triggers above.
