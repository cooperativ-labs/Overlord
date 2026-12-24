# Refactor Review — duplication (all areas) — 2026-12-22

## Scope

Scheduled cross-area review for one smell: **functionality that agents re-wrote because they did
not notice it already existed** — duplicate helpers, identical bodies under different names, and
parallel code paths for the same workflow. Areas: `backend/`, `packages/{core,contract,presentation,mcp-ui}`,
`cli/`, `desktop/`, `webapp/`, `database/`, `auth/`, `automations/`, `scripts/`. Tests, generated
files, `dist*` and `connectors/` (ships standalone) were excluded.

This review follows [2026-11-23-duplication.md](2026-11-23-duplication.md). Its follow-ups were
re-checked first; already-fixed items are listed below and not repeated as findings.

### Method

- Counted repeated function names repository-wide and read each copy side by side.
- Hashed function bodies (exact, and with identifiers/strings normalised) to find renamed copies.
- Grepped common idioms (`.map(() => '?')`, `trim() || null`, `instanceof Error ? .message`,
  `git worktree list --porcelain`, `navigator.clipboard`, localStorage keys, …).
- For every finding, chose as canonical the copy that already had an export, tests or the most
  callers, and recorded any behaviour drift between copies.

Contract impact: none (planned). Every accepted remediation is internal to a module or package
and keeps REST routes, protocol commands, MCP tools, schemas, vocabularies and shared algorithms
unchanged. Each objective re-checks this and declares its own impact; any objective that finds a
contractual effect must land the contract edit and version bump with its code.

## Fixed since 2026-11-23

Everhour popovers (shared `TimerPopover`), MissionDrawer resize, backend-profile hook, directory
picker hook, `/api/meta` cache key, most `errorMessage` copies, user-token env chain
(`readEnvUserToken`), named owner-only atomic writes, channel-client bootstrap (one copy left),
CLI response helpers, desktop `auth.json` copy, interactive backend config, desktop TOML renderer
(now `database/src/local-toml.ts`), `chat/static-cache.ts` `canonicalJson`.

## Accepted findings → remediation objectives

| Obj | Area | Findings | Agent |
|---|---|---|---|
| A | backend | "Active profile or 401": 5 named + ~12 inline copies while `db.ts` `requireCallerProfileId` exists. `assertProject` (github) / `assertProjectExists` (everhour) + 3 inline `SELECT workspace_id FROM projects`. Mission/objective by display id ×3 (`rbac.ts`, `objective-ref.ts`, `protocol/addressing.ts`). `isPreferenceType` = `isNotificationType`. `requireActor` ×2. Everhour project/mission time ops. | Opus |
| B | core local-target | Two `git worktree list --porcelain` parsers + 3 line scanners + inline `listWorktrees`; `exactRoot` ×2 (+inline); `inside()` ×2; `plural()` ×3. | Opus |
| C | core / backend | `createProject` implemented twice (`backend/repository.ts` REST vs `core/service/projects.ts` protocol/MCP). | Opus |
| D | core / backend | JSON-object column parsers ×6 (`parseSettings`, `parseDetail`, `parseSettingsJson`, `parseMetadata`); driver timestamp→ISO ×4 (+inline); `slugify` ×2; `optionalString`/inline `trim()||null` vs `trimmedOrNull`; `sortKeys` vs `canonicalJson`; UUID regex ×4; 67 inline `.map(() => '?')` + private `placeholders()` vs `sqlPlaceholders`. | Sonnet |
| E | cli | `asJsonObject` = `asRecordOrNull`; array-tolerant `asRecord` ×3; `trimmedOrNull` ×4; trimmed-flag ×3; `digest` ×2 + sha256 one-liners; config-file writes bypassing `writeFileAtomicallyPreservingMode`; 4 inline owner-only writes; leftover channel-client bootstrap. | Sonnet |
| F | cli | "env token else stored token if backend URL matches" ×3 (`auth-credentials`, `backend-client`, `auth-status`); ~12 hand-rolled hashed global-state paths. | Opus |
| G | database / auth | SQLite migration runner copied in `launch-local.ts` (drifted: no rollback, no WAL fallback); `resolveDatabasePath` = `resolveDefaultDatabasePath`; auth opens SQLite without the shared opener; `postgresSearchPath` ×2. | Opus |
| H | scripts / automations | Release-script `fail`/`run`/`runCapture`/`applyReleaseGate`/version readers ×2–3; Gemini JSON call ×3. | Sonnet |
| I | webapp / mcp-ui | `shortSha` ×4, `plural` ×3, second `relativeTime` in git `SyncBar`; default-project window ×3; `actorInitials`; display-name fallback ×5; backend-scoped storage key ×3; external-store boilerplate ×5; manual clipboard ×2; inline error-message copies ×8; inline query keys; mcp-ui `isObject`/`text()`/tone maps; Everhour `use*TimerControls`. | Sonnet |
| J | webapp | Project name/colour editing workflow ×2 (+colour-only copy); workspace-grouped project picker ×5. | Opus |

## Declined — need an owner decision (behaviour or interface would change)

1. **Security check:** `packages/core/service/project-execution-target.ts:277` private
   `resolveProjectId` accepts only a UUID and never calls `requireProjectInScope`. REST gates scope
   in `projectServiceContext`; core callers `agent-orchestration.ts:54`,
   `terminal-session-observer.ts:83`, `local-target-mutation-queue.ts:49` were not verified.
2. **Two title rules:** core `initialTitleFromInstruction` (first line, 80, `...`) vs automations
   `deriveTitleFromInstructionText` (whole text, 100, `…`), so a title can be rewritten from one rule
   to the other after creation.
3. **`stableJson` vs `canonicalJson`:** the `repository-reads.ts` copy feeds operation-reuse
   digests; switching could flip 409 reuse detection on in-flight keys.
4. **`.env` parsers:** `scripts/load-repo-env.mjs` vs `database/src/local-env-file.ts` differ on
   `export`, backticks, `\n` and inline `#`.
5. **`overlord.toml` writers ×3:** desktop still drops `database_path`, `database_url`,
   `default_model`; `writeConfig` drops a user `[agent_catalog]`. Config-format interface.
6. **Desktop CLI resolution order** (bundled-first vs PATH-first).
7. **Process-alive checks** disagree on EACCES/EPERM.
8. **Visible-format formatters:** byte and elapsed-time formatters, inline `toLocaleString()`,
   `memberInitials` (first two chars) vs `initialsFor`, `ProjectColorDot` shapes.
9. Low value: `invalidInput` ×3, `instanceof Error` idiom, two mini JSON-Schema validators,
   migration file listers.

## False positives (same name, different job)

`digest` (core cursor vs database identity), `decodeCursor`, `readProjectLink`, `unavailable`,
`agent-session/pure/text.ts` `truncate`, `protocol/agent-launch.ts` `optionalString`,
`promptLine` wrappers, `hook-event.ts` `stringOrNull` (no trim), `trust.ts` CAS write, the five
`Badge`s, three `GeneralPage`s, sidebar resize, OAuth `parseJsonResponse`, mcp-ui `useClockLabel`
and `STATUS_TONE`, per-script `main`/`parseArgs`/`fail`.
