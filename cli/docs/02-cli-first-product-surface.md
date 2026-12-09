# CLI First Product Surface

## Goal

Make Overlord usable from the terminal before the web app exists. Every core workflow should have a CLI path, and later UI work should call the same underlying operations.

## Command Groups

### General Commands

Requirements:

- `ovld help`: print top-level command help.
- `ovld version`: print CLI and local runtime version.
- `ovld doctor`: validate backend reachability, connector installs, supported agent binaries, project metadata, and common permission/path problems. Also warns when the credentials directory (`~/.ovld` / `OVLD_HOME`) is nested inside a known cloud-sync root (iCloud Drive, Dropbox, OneDrive, Google Drive), since that silently replicates the plaintext token off-device. On hosted backends, warns when execution targets are still stamped with the backend/container host fingerprint (see `developer-instructions/upgrading-client-checkout-bridge.md`).
- `ovld serve [--host <h>] [--port <p>] [--db <path>] [--json]`: local/backend-package command, not required in the published npm CLI. It boots the web/REST server that owns SQLite for local mode. The desktop app can ship and supervise this backend; a future db-only/local backend app may do the same.
- `ovld update [--check] [--force] [--json]`: check npm for the latest published `overlord-cli` version and, unless `--check` is passed, update the globally installed CLI via `npm install -g --no-fund overlord-cli@latest`.

### Configuration Commands

Requirements:

- `ovld init`: create or update `overlord.toml` with the default local backend URL.
- `ovld auth login`: first-run onboarding for the CLI. It verifies that a backend
  URL is configured before any login step. If not, it presents the `ovld config`
  backend selector first. On cloud backends, email/password login stores a
  full-scope `USER_TOKEN` minted from the transient session so runner/protocol
  commands use token auth.
- `ovld config get/set/list`: inspect and update local configuration. `ovld
config set` opens the interactive backend selector; `ovld config set local
[url]` points the CLI at a local backend URL (default
  `http://127.0.0.1:4310`); `ovld config set cloud <url>` points it at a hosted backend URL.
- `ovld user-token create/list/revoke/rename`: manage user-owned non-interactive credentials. `create --label <l> [--expires-in 90d] [--no-expiry] [--scope full|mission-lifecycle]` mints a token (defaulting to a 90-day expiry and `full` scope) and prints the secret exactly once; `--scope mission-lifecycle` restricts the token to mission/objective/session/runner permissions. `list [--json]`, `revoke <id>`, and `rename <id> <label>` manage existing tokens. Token secrets are never reprinted, and `out_…`-shaped values are redacted from CLI diagnostics.
- `ovld create-project --name "<name>" [--directory <path>|--no-directory]`: create a project and optionally register the current directory.
- `ovld add-cwd [--directory <path>] [--project-id <id-or-name>] [--key <resourceKey>] [--primary true|false]`: link a checkout to a project. When `--key` is omitted, the resource key is reused from existing `.overlord/project.json` metadata when present, otherwise derived from the label or directory basename. When `--project-id` is omitted on an interactive terminal, lists your projects and prompts you to pick one; non-interactively it falls back to the discovered or most recent project.
- `ovld add-et --name "<name>" [--workspace-id <id-or-name>]`: announce this machine as an execution target, independent of any launch/claim/resource-linking activity. Provisions (or idempotently reuses) the acting machine's local target and applies `--name` as its label; re-running with a new name renames the same target. Workspace-scoped and parentless: registers in your sole workspace, honors an explicit `--workspace-id`, or lists your workspaces and asks you to choose when membership is ambiguous.
- `ovld protocol discover-project [--working-directory <path>] [--project-id <id-or-name>]`: resolve the project for a path or explicit project.

### Mission Commands For Humans

Requirements:

- `ovld create "<objective>"`: create a draft mission/objective from a prompt-like string. Add `--objective-agent`, `--objective-model`, and `--objective-reasoning-effort` to choose its launch assignment. `ovld prompt` accepts the same flags and forwards the selected model and effort to launch.
- `ovld create --objectives-json '[{"instructions":"...","autoAdvance":true}]'`: create one mission with ordered objectives. `--auto-advance` / `--no-auto-advance` set the default when an item omits `autoAdvance`.
- `ovld inbox create --title "<title>" --objective "<objective>": create a private, account-owned unassigned capture; `ovld protocol create --unassigned-to-project` is the protocol equivalent.
- `ovld prompt "<objective>"`: create a mission and immediately queue or launch execution.
- `ovld attach [missionId] [agent]`: search/select a mission and queue an agent. Optional `--objective-id` pins the queued objective; without it, the CLI picks a launchable objective (`submitted`, then `launching`, then `draft`) rather than always using position 0.
- `ovld missions list [--status <csv>] [--project-id <id-or-name>] [--limit <n>]`: list missions. `--status` filters status TYPES, not the project-defined names on a board.
- `ovld statuses list --project-id <id-or-name> [--json]`: list one project's board columns. Statuses are defined per project, so this is the only way to discover a specific board's names and order.
- `ovld mission context <missionId>`: print the assembled context for a mission without starting a session.
- `ovld protocol search --response-version 2 --query "<text>" --status execute,review`: organization-bounded search with result metadata. `--status` is a CSV of status TYPES (`draft`, `next`, `execute`, `review`, `complete`, `blocked`, `cancelled`), never project-defined status names. V2 supports `--project-id`, `--resource-key`, `--date-field`, `--from`, and `--to`; date bounds are `[from, to)` and a field defaults to `updatedAt` only when a bound is provided.
- `ovld protocol add-objectives --mission-id <id> --objectives-json '[{"instructions":"..."}]'`: append objectives to an existing mission. Each item may set `autoAdvance`.
- `ovld protocol update-objective --objective-id <id> --auto-advance|--no-auto-advance`: turn auto-advance on or off for an existing objective.
- `ovld protocol update-objective --objective-id <id> --instruction-text <text>|--instruction-text-file <path|->`: edit instruction text on a draft or future objective.
- `ovld protocol discuss-objective --mission-id <id>`: mark a draft objective submitted without attaching.
- `ovld protocol record-work`: record work already completed in chat as a review mission without an active session.

### Launch Commands

Requirements:

- `ovld launch <agent> --mission-id <missionId>`: launch the selected agent in the right working directory with assembled context.
- `ovld restart <agent> --mission-id <missionId>`: resume when the agent supports native resume.
- `ovld connect`, `ovld run`, and `ovld resume` can remain compatibility aliases if useful.
- Direct launch syntax can be supported later: `ovld <agent> "<prompt>" [overlord flags] [-- agent flags]`.

Launch flags to preserve:

- `--working-directory <path>`
- `--model <identifier>`
- `--thinking <level>` where the target agent supports it
- repeated `--flag <value>` passthrough
- `--pre-command <wrapper>` for wrappers such as container or remote execution helpers
- `--terminal <launcher>` to open the agent in a new terminal window (built-in `iTerm2`/`Terminal`, or a prefix command), overriding the stored terminal profile; `--no-terminal` forces an inline launch
- `--allow-uninstalled` for custom/experimental agents

SSH flags can be deferred:

- `--ssh-command`
- `--remote-working-directory`
- `--server-multiplexer`
- `--tmux-command`

### Runner Commands

Requirements:

- `ovld runner once`: claim and launch at most one queued request.
- `ovld runner start`: poll continuously.
- `ovld runner status`: show local runner identity and visible queue.
- `ovld runner clear <objective_id>`: clear one active request.
- `ovld runner clear-all`: clear every active request visible to the local instance/user.

### Connector Commands

Requirements:

- `ovld setup`: interactive first-run configuration for backend target, agent connectors, and terminal launcher.
- `ovld agent-setup`: list installable connectors.
- `ovld agent-setup <agent>`: install/repair one connector.
- `ovld agent-setup all`: install/repair all supported connectors.
- `ovld doctor`: report connector status, stale/missing files, and malformed, expired, or revoked `USER_TOKEN` configuration once token auth is enabled.

Initial supported agents should be:

- Codex
- Claude Code

Next supported agents:

- Cursor
- Antigravity
- OpenCode
- Custom command adapters

## Output Contracts

Requirements:

- Machine-readable JSON should be available for all commands used by agents or scripts.
- Human commands should be concise by default and support `--json`.
- Protocol commands should return JSON by default.
- Commands that produce values needed by shell scripts may also print stable `KEY=value` lines on stderr, for example `SESSION_KEY=...` and `PROJECT_ID=...`.
- Errors should include an actionable fix when possible.

## Local Files

### `overlord.toml`

Requirements:

- Located at the instance or project root, depending on final packaging.
- Configure instance name, backend URL, default agent/model, terminal launch preferences, connector paths, and runner polling defaults.
- Backend keys:
  - `backend_mode` — `local` or `cloud`.
  - `backend_url` — REST/backend base URL. Local mode defaults to `http://127.0.0.1:4310`; cloud mode stores the hosted backend URL.
- Legacy database keys (`database_path`, `database_url`) are owned by local/backend packages such as Desktop, not by the published npm CLI.
- Optional `[agent_catalog]` tables customize which agents and models are offered in the web UI (merged over bundled defaults on seed and catalog refresh).
- Include commented examples for common terminals and agents.

### `.overlord/project.json`

Requirements:

- Written into linked `read_write` project directories.
- Stores every project this checkout is linked to in an additive `projects` array.
  Top-level `projectId` / `resourceId` / `isPrimary` are the primary-project
  projection (the unique `projects[]` entry with `isPrimary: true`, or the most
  recently linked entry when none is primary) so older readers keep working.
- At most one project is `isPrimary: true` — whichever project most recently set
  this resource as its primary. Linking as a non-primary resource does not steal
  that flag. Agents associating missions from the checkout use that primary
  project unless they pass an explicit `--project-id`.
- Must remain tracked: linking never ignores `project.json` or the whole `.overlord/` directory.
- Is exclusively managed by Overlord. Linking writes a marked no-edit rule to the checkout's `AGENTS.md` and `CLAUDE.md`.

### `~/.ovld/` (global CLI config) and local backend data

Requirements:

- The published CLI stores global config under `~/.ovld/` (overridable with `OVLD_HOME`) and talks to a backend URL.
- Local SQLite files and `local_fs` object storage are owned by the local backend/Desktop package, not by the published CLI.

### `.overlord/tmp/` And `.overlord/logs/`

Requirements:

- Reserved for context files, connector hook diagnostics, temporary settings, and launch scratch files.
- CLI commands that run inside a linked project should opportunistically prune stale `.overlord/tmp/` entries instead of letting the directory grow without bound.
- Pruning must be best-effort and age-based so recent follow-up context remains available across short mission-review windows.
- Must be gitignored by generated `.gitignore` suggestions.
- Do not gitignore the whole `.overlord/` directory by default because `project.json` is durable metadata.
- `ovld create-project` and `ovld add-cwd` add precisely `.overlord/tmp/` and `.overlord/logs/` to a connected checkout's `.gitignore` when those patterns are absent.

## MVP CLI Acceptance Criteria

- A user can initialize Overlord locally and create a project from an existing repository.
- A user can create a mission with ordered objectives from the CLI.
- A user can list and inspect missions.
- A user can launch an agent on a mission from the CLI.
- An agent can attach, update, ask, and deliver through `ovld protocol`.
- `ovld doctor` catches missing agent binaries, missing connector installs, invalid project metadata, missing database file, and missing primary working directory.
