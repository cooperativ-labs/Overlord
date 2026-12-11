# Refactor Review — cross-area (dead code, legacy, duplication) — 2026-12-11

## Metadata
- Area: cross-area. This was an ad-hoc audit, not a rotation slot. It covered agent connectors, the
  announcement (agent posting) board, MCP, the CLI and the backend/core, with a pass over the
  webapp and desktop.
- Roots reviewed: `connectors/`, `mcp/`, `cli/src/`, `backend/`, `packages/core/`,
  `packages/contract/`, `packages/mcp-ui/`, `webapp/web/`, `desktop/src/`, `scripts/`
- Contract version at review: 182.38.0
- AI model: Claude Code
- Commit: 3e292fb
- Premise from the user: there are no legacy users. Code that exists only for clients older than
  the current desktop app and mobile app can be removed. The mobile app is an external Swift
  REST consumer (`contract/architecture.md` §11), so routes that it may still call need a check
  before they are removed.

## Measurements
This is the first cross-area run, so there is no previous column. Counts are source files, with
tests included and generated and vendored files excluded.

| Area | Files | Lines |
|---|---:|---:|
| backend | 383 | 109,952 |
| packages/core | 276 | 90,784 |
| packages/contract | 21 | 20,573 |
| packages/mcp-ui | 39 | 8,187 |
| cli | 193 | 56,236 |
| mcp | 11 | 2,916 |
| connectors | 11 | 5,232 |
| webapp | 541 | 95,196 |
| desktop | 42 | 6,018 |
| database | 54 | 9,791 |
| auth | 14 | 1,628 |
| automations | 35 | 5,808 |
| scripts | 48 | 12,347 |

The largest files, and the fastest-growing:

| File | Lines | Note |
|---|---:|---|
| `connectors/core/scripts/overlord-mcp.mjs` | 4,554 | 479 lines in July |
| `cli/src/commands.ts` | 3,336 | `runProtocolCommand` is about 796 lines and `runManagementCommand` about 775 |
| `packages/core/service/announcements.ts` | 2,294 | |
| `cli/src/protocol-help.ts` | 1,755 | |
| `mcp/server.ts` | 1,419 | 379 lines in July |
| `cli/src/connectors.ts` | 1,273 | |

The tracked bundle `backend/dist-server/index.cjs` (with its `.map`, 24 MB) is not counted. The
build creates it (`Dockerfile:80,91`, `.github/workflows/release.yml:54-55`), yet it is also
committed.

## Summary
The recent feature work (the announcement board, the agent-session channels, the MCP widgets and
more harness connectors) left three kinds of debt:

1. **Dead subsystems kept alive by compatibility paths that have no users.** Examples are the
   session-input queue, the callback-harness channel path, OpenCode, tombstones and retired-flag
   tables, unscoped catalog routes, and legacy credential and migration code.
2. **Hand-maintained copies of contract-owned rules that have already drifted.** Examples are the
   objective-state sets, the session-key lookup, the runner loops, the Codex and Cursor hooks,
   the slash commands, and the MCP and CLI protocol tables.
3. **Oversized modules** that grew with the features: `commands.ts`, `announcements.ts`,
   `connectors.ts` and `overlord-mcp.mjs`.

In my judgement the highest-value change is to generate the MCP tool and CLI protocol tables
from `contract/protocol-commands.yaml` (coo:1485.d90z and zp8c). Most of the drift found in this
audit flows through those hand-written tables. The audit also found eight bugs (B1–B8 under
"Adjacent findings"), and all of them are now in missions.

## Findings

These findings were filed as six missions. The table maps each finding to its mission. The
mission objectives hold the full evidence, steps, contract impact and risk for each finding, so
this report does not repeat them.

| Mission | Theme | Objectives |
|---|---|---|
| coo:1482 | Remove dead subsystems and legacy code | 17 (7 simpler, 10 complex) |
| coo:1484 | Consolidate duplicated helpers | 5 |
| coo:1485 | Generate MCP and CLI protocol surfaces from the contract; fix the audit's bugs | 5 |
| coo:1486 | Fix drifting duplicates | 5 |
| coo:1487 | Split oversized modules (runs after coo:1482–1486) | 5 |
| coo:1488 | Consolidate recurring webapp, desktop and CLI duplicates (runs after coo:1482–1487) | 4 |

### F1. Delete dead subsystems and legacy compatibility code (coo:1482)
- **Value / Effort**: High / L, split into 17 independently landable objectives
- **Dimension**: Dead and vestigial code
- **Evidence**:
  - Orphaned connector scripts, Scribe leftovers and the marketplace stub, plus the tracked
    `backend/dist-server/`.
  - CLI local-state migrations and the branch fallback. `cli/src/latch-discovery.ts` is a
    10-line re-export that nothing imports.
  - `enqueueSessionInput` (`packages/core/service/agent-session/inputs.ts:139`) is called only
    from tests.
  - The callback-harness channel path and the OpenCode adapter.
  - Tombstones and retired-flag tables.
  - Unscoped catalog and launch-settings routes.
  - Legacy credentials and plaintext Everhour keys.
  - Execution-target diagnostics.
  - The migration ledger and finalizers.
  - Legacy narrative state, and fallbacks in the webapp for old servers.
  - Routes gated on the mobile app, JSON-RPC batching and `GET /mcp`.
  - `searchMissionsV2` (`webapp/web/lib/api/missions.ts:72`) has no caller in the webapp. Only
    the mobile app decides whether it stays.
- **Proposed change**: Each objective first proves that the code is unneeded (callers, the
  mobile app's REST usage, contract references), then deletes it together with its tests.
- **Contract impact**: Several objectives remove REST routes, protocol flags or vocabulary
  values. Each of these is **major** and needs an impact list. Each objective declares its own.
- **Risk**: The mobile app depends on REST routes that this repo cannot see. The objectives that
  touch routes gated on the mobile app must confirm against the Swift client first.

### F2. Consolidate duplicated helpers (coo:1484)
- **Value / Effort**: Medium / M
- **Dimension**: Duplication with divergence
- **Evidence**:
  - Five SemVer comparators.
  - Six `<bin> --version` probes, with the harness version gates hardcoded instead of read from
    the descriptors. `CODEX_APP_SERVER_VERIFIED_VERSION = '0.170.0'` is at
    `cli/src/agent-session/codex-app-server/protocol.ts:25`, while the descriptor says 0.171.0.
  - Three CLI helpers that print refusals.
  - Seven copies of the channel-client bootstrap.
  - The `initialTitleFromInstruction` pair.
  - The token env chain.
  - Five "code + Copy button" components.
  - Three `/api/meta` caches.
  - A hand-written copy of the desktop bridge type.
  - The MCP render helpers.
  - A byte-identical `branch-planning.ts` in the CLI.
  - `ovld create` and `ovld prompt` re-implemented over REST.
- **Contract impact**: Mostly none. The wording of the bridge token in the contract is a patch.

### F3. Generate the MCP and CLI protocol surfaces from the contract (coo:1485)
- **Value / Effort**: High / L
- **Dimension**: Types and contracts
- **Evidence**:
  - The mapping from MCP tool to Protocol flag is hand-written in `mcp/server.ts`.
  - The CLI's protocol tables, the announcement limits and `requiresSessionKey` are hand-copied
    from `contract/protocol-commands.yaml`.
- **Proposed change**: Write one declarative binding for the MCP tools (d90z), and generate the
  CLI tables from the yaml (zp8c).
- **Also in this mission**: three behaviour fixes found by the audit. These are B2, B4 and B5;
  see "Adjacent findings".

### F4. Fix duplicates that have already drifted (coo:1486)
- **Value / Effort**: High / M
- **Dimension**: Duplication with divergence
- **Evidence**:
  - **wjy1, objective-state sets.** `resolveActiveObjectiveId` (`cli/src/commands.ts:582-595`)
    leaves out `submitted` and the ambiguity 409 that the server returns
    (`packages/core/service/protocol.ts:310-335`). `PARALLEL_BLOCKING_OBJECTIVE_STATES`
    (`cli/src/branch-preparation.ts:435-439`) is a copy of `automations/src/index.ts:65`.
  - **1a1a, session-key lookup.** The lookup exists 4 times: `announcements.ts:530-587`,
    `protocol.ts:429-470`, `report-draft.ts:1271-1279` and
    `delivery-summary-publication.ts:183-205`. The board's copy loses the recovery hint for a
    session that ended at delivery.
  - **9j88, runner loops.** `runner start` (`commands.ts:3093-3128`) polls every 3000 ms with no
    jitter. `runner supervise` (`commands.ts:3136-3194`) polls every 5 s with jitter, as
    `architecture.md:143` documents.
  - **9z5z, Codex and Cursor hooks.** These hooks embed Python. They hardcode `~/.ovld` and so
    ignore `OVLD_HOME`. They read `/tmp/.overlord-session-<b64cwd>`, which nothing writes. The
    target shape is the thin `ovld protocol hook-event` wrapper that the Antigravity hooks
    already use.
  - **ymfn, slash commands.** 8 commands exist in 3 copies (Claude, Cursor, Antigravity), and the
    copies differ by 3–26 lines.
- **Contract impact**: wjy1 is a patch. 1a1a is none or patch. The other objectives are none.

### F5. Split the oversized modules (coo:1487)
- **Value / Effort**: Medium / L
- **Dimension**: Module size and cohesion
- **Evidence**: see the largest-files table above.
  - `announcements.ts` builds the author view 4 times.
  - `isUniqueViolation` lives in `packages/core/service/delivery-finalization.ts:208`.
  - `overlord-mcp.mjs` has these regions:
    - transport: lines 1-120
    - hand-written tools: lines 180-3040
    - dispatch: lines 3044-3930
    - hooks: lines 3930-4265
    - status line: lines 4266 to the end
  - `mcp/render-missions.ts:287` builds the mission cards in the MCP layer.
- **Proposed change**:
  - Split `commands.ts` into one module per command family.
  - Split the announcement service into modules.
  - Give each harness its own setup writer.
  - Split `overlord-mcp.mjs` into source modules, bundled into one file at build time.
  - Add a Protocol `mission-cards` command (ejy2), which is a **minor** contract change.
- **Sequencing**: This mission runs after coo:1482–1486, because those missions delete and move
  code in the same files.

### F6. Consolidate the recurring webapp, desktop and CLI duplicates (coo:1488)
- **Value / Effort**: Low–Medium / M
- **Dimension**: Duplication with divergence
- **Evidence**: The 2026-11-23 duplication review reported these items too, and they are still
  open:
  - `MissionTimerPopover` and `ProjectTimerPopover`.
  - The directory picker, in 3 copies: `ProjectCreatorModal`, `AddResourcePage` and
    `AddSourceForm`.
  - `BackendLoginPanel` and `BackendPage`.
  - Hand-written resize code in `MissionDrawer`, although `use-resizable-sheet-width.ts` exists.
  - The initials helper, in 3 copies.
  - About 120 inline `instanceof Error ? ….message` expressions and 4 local `errorMessage`
    helpers.
  - The desktop's `tomlString`/`renderOverlordToml` (`desktop/src/backend-config.ts:13,68`),
    which repeat `cli/src/config.ts:95`.
  - The desktop's `loadEnvFile` (`desktop/src/main.ts:402`), which repeats `cli/src/env.ts`.
  - `desktop/src/cli-auth-sync.ts`, which re-implements the CLI's `auth.json`.
  - The backend-configuration prompt flow, in `cli/src/setup.ts:111` and
    `cli/src/management.ts:23,74`.
- **Contract impact**: None.

## Recommended sequence
1. **coo:1482 (dead code).** Run this first. Every later mission gets smaller once dead code is
   gone. Inside the mission, its objectives are independent, except that 236z should land
   before coo:1486.9z5z.
2. **coo:1484 and coo:1485.** These can run in parallel with the tail of coo:1482. The bug
   fixes in coo:1485 (vr2j, err3, cs4z) should not wait.
3. **coo:1486.** 9z5z depends on coo:1482.236z and coo:1484.4ab4.
4. **coo:1487.** Run only after missions 1–3 above have landed.
5. **coo:1488.** 823e depends on coo:1487.2z6m.

## Explicitly not recommended
These are group 4, the low-value items. I deferred them; they are not worth a mission alone:
- `addProjectResource` is used only by tests, while production writes through
  `backend/repository.ts` `insertProjectResource`. Fold this in when the repository/service seam
  next changes.
- About 80 exports are used only inside their own file. This is lint-level noise; knip produced
  too many false positives (it missed subpath exports such as
  `@overlord/contract/delivery-report` and `ext/*`).
- `repeatedFlagValues` and `repeatedLaunchFlags` duplicate each other, and the
  `--expected-revision` check is inconsistent. coo:1485.zp8c and coo:1487.2z6m will likely make
  both go away.
- The active-backend localStorage key, the `string[]` branch of `normalizeAgentLaunchFlags`, the
  `legacyDeliveryReport` rename, and `relativeTime` in `SyncBar`.

These are group 5, decisions for a person rather than refactors. All three were decided on
2026-12-11:
- **Announcement migrations and ADRs: keep them as they are.** The migrations were not yet in
  production, but migrations 2 and 3 only add tables and columns, and a squash would fail the
  migration ledger's checksum check on any database that already applied them. ADRs are an
  append-only log. The plan is now marked implemented, with its open items listed.
- **`openai/outputTemplate`: remove it.** OpenAI's Apps SDK reference calls it an "optional
  compatibility alias" for `_meta.ui.resourceUri`, which ChatGPT reads. Removing a tool-metadata
  field is a major contract change, so it lands with coo:1482.rajr, the objective that removes the
  other MCP legacy code.
- **ChatGPT tool surface: no restriction, and no publication packet for now.** ChatGPT orchestrates
  agents and can also work on objectives itself, so it legitimately needs nearly every hosted tool.
  Filtering it to a subset (by recording the OAuth redirect origin on the token) was built and
  dropped. The packet (`mcp/docs/chatgpt-app-publication.md`) was deleted. It was the only file
  that existed just for the ChatGPT store submission, and it was already out of date: it listed 20
  of the 50 tools that ChatGPT actually sees. Write a fresh packet immediately before submitting;
  the deleted one stays in git history (removed on 2026-12-11) for its listing fields and the
  submission blockers.

Also not recommended:
- The lazy assignment of `workspace_resource_id` (`backend/repository.ts:3009`) looks like a
  legacy fallback, but it is live: the field is set only when `requestedWorkspaceResourceId` is
  passed. Keep it.

## Adjacent findings
All eight of these are bugs and are now filed in a mission:
- **B1**: `cli/src/connectors.ts:665,741-743`. `ovld setup codex` deletes the user's
  `~/.codex/AGENTS.md` without any condition. Filed as coo:1482.gkee.
- **B2**: The agent-session sweeps never run: `expireLostChannels` (`channels.ts:666-700`),
  `releaseExpiredRequests` and `cancelRequest` (`requests.ts:620-680`). Filed as coo:1485.vr2j.
- **B3**: The casing `Overlord_USER_TOKEN` is wrong in hooks and the env chain. Filed as
  coo:1484.4ab4.
- **B4**: The instructions and the service choose the default announcement board differently.
  Filed as coo:1485.err3.
- **B5**: The role checks in core ignore the token scope
  (`project-resource-read-bindings.ts:59-75`). Filed as coo:1485.cs4z.
- **B6**: The desktop's `revealInFinder` is unused and accepts any path. Filed as coo:1482.67qw.
- **B7**: `backend/dist-server/` is tracked in git. Filed as coo:1482.ar88.
- **B8**: The Codex verified version has drifted (0.170.0 in code, 0.171.0 in the descriptor).
  Filed as coo:1484.9y61.

## Verification for this area
Each objective lists its own checks. These apply to all of them:
```bash
yarn typecheck
yarn lint
yarn test
yarn contract:check
yarn connectors:check
yarn test:conformance
```
Run `contract:check` when the contract changes, and `connectors:check` when `connectors/`, the
MCP tool catalog or the harness capabilities change. `connectors:check` covers the version sync,
the capabilities, the MCP tool catalog, and the Claude and Antigravity plugin checks. Run
`test:conformance` (Postgres) when core repository reads or announcements change. Connector edits
also follow `.claude/skills/connector-versions/SKILL.md`.
