# CLI Module

The `ovld` command-line surface — Overlord's primary, CLI-first product.
This module is the home for everything a user or agent invokes as `ovld …`.

## Table of Contents

- [For Users](#for-users)
  - [Setup](#setup)
  - [First run](#first-run)
  - [How the published CLI works](#how-the-published-cli-works)
  - [Point the CLI at a backend](#point-the-cli-at-a-backend)
  - [Headless / container setup](#headless--container-setup)
  - [Coordinate agents](#coordinate-agents)
  - [What requires the backend](#what-requires-the-backend)
- [For Developers](#for-developers)
  - [Contract Components](#contract-components)
  - [Documentation](#documentation)
  - [Code & Tests](#code--tests)
  - [In-repo build vs installed CLI](#in-repo-build-vs-installed-cli)
  - [Interaction Boundaries](#interaction-boundaries)

## For Users

### Setup

The CLI is **client-only**. Management commands, protocol sessions, and runner
queue operations all reach persistence through the backend URL you configure — only
local commands such as `help`, `version`, `update`, `config`, and connector setup
work without one. First-time setup is about **pointing
`ovld` at a backend** and verifying it is reachable.

### First run

Install the published package:

```bash
npm install -g --no-fund overlord-cli
```

After installing the published package:

```bash
ovld auth login
```

Login verifies that a backend is configured. If none is set yet, it walks through
`ovld config` first — local setup offers `http://127.0.0.1:4310` as the default
backend URL; cloud setup accepts a hosted backend URL.

Then confirm the connection and continue with projects, missions, and agents:

```bash
ovld doctor
ovld config list
```

See [Getting Started](https://github.com/cooperativ-labs/Overlord/blob/main/docs/getting-started.md) for the full walkthrough from
install through first delivered mission.

### How the published CLI works

The npm package ships command parsing, config/auth onboarding, connector setup,
an HTTP backend client, and the local runner/agent launcher. Production builds
bundle the shared `@overlord/core` runtime (and any JS it pulls from other
workspace packages, such as display-id helpers in `@overlord/database`) into
`dist/index.js`, so the tarball does not depend on other Overlord packages at
install time. It still does **not** ship SQLite, `better-sqlite3`, migrations,
or a local database runtime.

```mermaid
flowchart LR
  cli["ovld npm CLI"] -->|"HTTP /api/*"| local["Desktop or local backend"]
  cli -->|"HTTP /api/*"| cloud["Hosted backend"]
  local --> sqlite["SQLite"]
  cloud --> postgres["Postgres"]
  cli -->|"spawn"| agent["Local agent CLI"]
```

Local mode means `ovld` talks to a backend already running on your machine,
normally Desktop or a future db-only local backend. Cloud mode means `ovld`
talks to a hosted Overlord backend. In both modes, the backend owns persistence
and migrations; the CLI is a client of that backend.

### Point the CLI at a backend

Configuration lives in `overlord.toml` — a per-instance, uncommitted file
(gitignored; generate it with `ovld init`, or copy `overlord.toml.example`),
discovered from the current directory upward, or in `~/.ovld/overlord.toml` for a
global install.

| Mode               | Config key    | How to set it                                                       |
| ------------------ | ------------- | ------------------------------------------------------------------- |
| **Local backend**  | `backend_url` | `ovld config set local [url]` — defaults to `http://127.0.0.1:4310` |
| **Hosted backend** | `backend_url` | `ovld config set cloud <url>`                                       |

`ovld config set` without arguments opens the interactive backend selector.
These commands, `ovld setup` and `ovld init` change only the backend keys in an
existing `overlord.toml`; all other settings, tables and comments stay. (Comments
are lost only when the file uses a layout that cannot be edited in place, such as
a multi-line value for a backend key.) A file that is not valid TOML is refused.
`ovld config list` shows the resolved target; `ovld doctor` checks that the
backend is reachable.

Environment overrides (useful in scripts and CI):

- `OVLD_HOME` — relocate the entire global `~/.ovld` data directory (SQLite, object storage, objective ledgers, and native-session caches)
- `OVERLORD_BACKEND_URL` — production/global backend target; an _explicit_ runtime value (shell export, container/launcher injection) takes precedence over the resolved `overlord.toml` `backend_url`
- `OVERLORD_BACKEND_URL_DEV` — **development-only** backend target, read solely by the in-repo source build and the dev/test tooling that runs it (`yarn dev`, the test harness). An installed/published `ovld` never reads it, and nothing aliases it into the production `OVERLORD_BACKEND_URL`
- `OVERLORD_WEB_PORT` — port the local backend binds when launched
- `OVERLORD_USER_TOKEN` / `OVLD_USER_TOKEN` / `USER_TOKEN` — bearer token sent to the backend when set (checked in that order; takes precedence over stored credentials)
- `DATABASE_URL` — Postgres connection string read by a backend you run yourself (service layer + Better Auth); the client-only CLI does not open it

Each `ovld` invocation resolves its own config and backend target
independently — it is **not** a single shared connection. Resolution order,
highest precedence first: an explicit runtime export of the channel variable
(`OVERLORD_BACKEND_URL`, or `OVERLORD_BACKEND_URL_DEV` for the dev build) set
before the CLI loads any env file → the per-instance `overlord.toml` `backend_url`
(what `ovld config set` writes) → the env-file default next to that `overlord.toml`
(`OVERLORD_BACKEND_URL_DEV` from `.env.local` for the source/dev build,
`OVERLORD_BACKEND_URL` from `.env.prod` for production/package builds) → a
hardcoded fallback. `overlord.toml` is a per-instance, **uncommitted** file
(gitignored like `.env.*`; generate it with `ovld init` / `ovld config set`, see
`overlord.toml.example`), so there is no shared config file to keep host-neutral.
A context-specific target — a Docker-internal host alias, another machine's
address — belongs in an explicit `OVERLORD_BACKEND_URL` set when that process is
launched. The dev-only `OVERLORD_BACKEND_URL_DEV` is read **only** by the source
build; an installed `ovld` resolves as production and ignores it (and `.env.local`)
even inside a dev checkout.

The local backend/Desktop package owns SQLite and migrations. The published npm
CLI only stores the backend URL and sends HTTP requests.

### Desktop and CLI authentication

Both the desktop app and the CLI authenticate to `/api/*` with a bearer token:

- **Session bearer** — from `ovld auth login` (email/password) or a desktop
  sign-in on the **local** backend. Stored in `~/.ovld/auth.json` for the CLI
  and in the desktop shell's encrypted settings for each backend profile.
- **USER_TOKEN** (`out_…`) — long-lived token from Settings → Tokens. Works for
  headless/CI use via `OVERLORD_USER_TOKEN` or `ovld auth login --token`.
  Interactive email/password login creates and stores a full 90-day `USER_TOKEN`
  automatically **in both local and cloud modes**, so runner/protocol CLI
  surfaces authenticate with a consistent, long-lived credential. (Local logins
  previously stored the raw 7-day Better Auth session token, which is why they
  expired far sooner than cloud logins.)

For an external automation that files missions in selected projects, create a
project automation token:

```bash
ovld user-token create --label "Feedback importer" \
  --scope project-automation --project <project-id> --no-expiry
```

Repeat `--project` to select more projects. The token can read those projects
and create missions with initial objectives using `ovld protocol create
--project-id <project-id> --objectives-json '[{"instructions":"..."}]'` or
`POST /api/missions`. The project default status applies when `statusId` is
omitted, and the mission is unassigned unless `assignedWorkspaceUserId` is
supplied. The token label appears as **Created via token** on its missions and
remains there after rename or revocation. The default expiry is 90 days;
`--no-expiry` disables it. Read the project's missions before creating a new
one on retry, since create has no idempotency key. This preset cannot manage
webhooks or call `prompt`, `record-work`, `add-objectives`, session, or launch
commands. Its exact REST and protocol route allowlist is in the
[authentication guide](../docs/src/content/docs/authentication-and-permissions.mdx).

For the **local** backend, desktop and CLI share `~/.ovld/auth.json`:

- Signing in through the desktop app writes the session bearer to `auth.json`, so
  `ovld` can use the same credentials without a second login.
- Running `ovld auth login` for the local backend writes `auth.json`; the desktop
  app imports that token on the next launch (or when switching back to Local) if
  it has no saved session for that profile.

**Cloud backends are separate.** Adding or switching to a cloud backend in the
desktop app updates `~/.ovld/overlord.toml` with the new `backend_url`, but it
does **not** update CLI auth. After switching backends in either surface, run
`ovld auth status` to confirm the CLI is pointed at the same URL and still
logged in. `auth status` also reports `expires_at` (with days remaining) when the
stored credential is a minted `USER_TOKEN`, so you can see a credential's
lifetime instead of just a logged-in boolean. If `credentialSource` is
`stored_mismatch` or `loggedIn` is false, run `ovld config set cloud <url>` (if
needed) and `ovld auth login`. Email/password login uses the session only once to
create a 90-day full `USER_TOKEN`, then stores that token in `auth.json`.

When a stored CLI credential is rejected with HTTP 401, `ovld` leaves `auth.json`
in place (a 401 can be transient) and tells you to run `ovld auth login` again.
To reconcile a broken login in one step, run `ovld auth repair`: it validates the
current credential, reports "healthy" when nothing is wrong, and otherwise clears
the stale stored credential and walks you through a fresh login.

### Headless / container setup

In a container, CI job, or any non-TTY environment, configure `ovld` entirely
through environment variables and non-interactive flags — no interactive prompts
are required. Each item below is a single command:

```bash
# 1. Database URL — Postgres persistence for a backend you run in the same
#    container (consumed by the service layer + Better Auth). Omit if the CLI
#    only talks to an already-running remote backend.
export DATABASE_URL="postgres://user:password@host:5432/overlord"

# 2. Backend URL — where the CLI sends HTTP /api/* requests.
export OVERLORD_BACKEND_URL="https://overlord.example.com"

# 3. Auth token — bearer USER_TOKEN sent with every backend request.
#    Generate one in Overlord Desktop: Settings > Tokens.
export OVERLORD_USER_TOKEN="out_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"

# 4. Agent connector — write the local agent connector config (non-interactive).
ovld agent-setup claude            # one of: claude | codex | cursor | pi | antigravity | all
```

Then verify the backend is reachable and authenticated:

```bash
ovld doctor
```

Notes for headless use:

- **No `ovld auth login` needed.** The token env vars (`OVERLORD_USER_TOKEN`,
  `OVLD_USER_TOKEN`, or `USER_TOKEN`) are read directly and take precedence over
  stored credentials. To persist a token to `~/.ovld/auth.json` instead, run the
  non-interactive `ovld auth login --token out_...` (works without a TTY).
- `ovld agent-setup` accepts `--home <dir>` to target a specific `OVLD_HOME`,
  `--dry-run` to preview, and `--json` for machine-readable output. List
  installable connectors with `ovld agent-setup --json`.
- `ovld agent-setup codex --export <dir>` renders the self-contained plugin
  package into an empty directory without changing the user's Codex setup.
- Codex runs the Overlord hooks only after you approve them in Codex `/hooks`,
  and needs approval again after every connector update. `codex exec` skips
  unapproved hooks silently. `ovld agent-setup codex` and `ovld doctor` report
  hooks that need approval. In an untrusted directory, `codex exec` also needs
  `--trust` to load project config and MCP servers (Codex 0.169+).
- Direct and fallback Codex terminal launches check custom options against the
  Codex CLI on the launch PATH before opening a terminal. Codex releases that
  enforce the legacy `-c` / `--config` vocabulary also reject unsupported
  override keys at this step. Older releases, including 0.170.0, may silently
  accept unknown config keys. If Codex rejects terminal `--full-auto`, use
  `--sandbox workspace-write` and `--ask-for-approval on-request`.
- Codex 0.179 can show a startup warning for the per-objective
  `-c model_reasoning_effort` override. The selected effort
  still applies. Switch Overlord to a dedicated launch option once Codex offers
  one that preserves per-objective effort across supported versions.
  [Upstream warning behavior](https://github.com/openai/codex/pull/68347)
- Codex app-server mode (experimental, Codex 0.170+): with the Codex launch setting
  *Run through the Codex app server* (Settings → Terminal & IDE), a project launch
  env var `OVERLORD_CODEX_APP_SERVER=1`, or that variable in the runner's own
  environment, `ovld launch` and runner claims run a Codex objective through a
  private Codex app server driven by `ovld agent-session sidecar --agent
  codex-app-server`. The terminal only attaches; a runner without a terminal needs
  none. `ovld agent-session attach [--objective-id <ref>]` opens the Codex TUI on
  a running session, and `ovld doctor` lists those sessions. The launch falls back
  to the terminal when Codex is missing or older than 0.170 (tested with 0.171).
  Approval cards are answered in the web app (only by the member who launched the
  session) or in the attached TUI; follow-ups, steering and interrupts are typed in
  the TUI. A direct `ovld launch` takes the session's approval policy and sandbox
  from `--flag` (for example `--flag=--ask-for-approval=on-request`); runners use
  the saved launch flags. The supervisor translates `--full-auto` to
  `workspace-write` with `on-request` approvals. While the session runs Codex
  trusts its working directory, so that checkout's Codex config, hooks and MCP servers load; the entry
  is removed when the session ends. Security model and troubleshooting:
  `connectors/adapters/codex-app-server/README.md`.
- `ovld models catalog --project-id <id|slug|name>` prints the project's workspace
  catalog as JSON, including enabled models, reasoning options, and defaults for
  objective assignment. Use `--workspace-id` to select a workspace directly or
  resolve an ambiguous project name.
- `ovld models codex [--provider <id>] [--json]` lists the models and reasoning
  efforts the Codex installation on this machine supports, asked live through a
  short-lived `codex app-server` (read only; it starts no thread). `--sync` also
  makes them the workspace's Codex models, so the model and effort picker offers
  what Codex can run (needs `launch:configure`; `--workspace-id <id>` picks the
  workspace). `ovld runner start` and the runner service send the same report when
  they start and every 6 hours. Your Codex account's email and ids never leave the
  machine; only the account type and plan are shown. Without a reachable Codex the
  command shows Overlord's bundled defaults. A Codex launch whose model or effort the
  installation does not list stops with the list of available models instead of
  failing in the terminal; when Codex cannot be asked, the launch is not checked.
- Claude Code needs version 2.1.328 or later: the plugin's hooks are `mcp_tool`
  hooks served by its bundled `plugin:overlord:overlord-hooks` MCP server, which
  needs `node` on `PATH`. `ovld agent-setup claude` and `ovld doctor` report an
  older Claude Code, a disabled plugin, or a hooks server that is not connected.
  Until that is fixed, follow-up capture, file capture and the Stop reminder are
  off; the `ovld protocol` commands still work as the fallback (declare changed
  files with `--paths`). `ovld launch` adds the fail-closed permission-decision
  hook only for sessions it launches with a session channel.
- `ovld agent-setup claude --status-line` adds a Claude Code status line that shows
  the session's bound mission and objective (display ids and titles) and whether it
  is awaiting an answer or approval, blocked on a question, or delivered. It is
  opt-in (an interactive `ovld agent-setup claude` asks, defaulting to no) and is
  written only when `~/.claude/settings.json` has no `statusLine`; an existing status
  line is kept, and setup prints how to pipe the same stdin into
  `ovld status-line --agent claude --payload-file -` from your own script. The
  command prints nothing in a session that is not bound to a mission, answers from a
  local cache, and refreshes it in the background. Remove the `statusLine` key to
  turn it off.
- `ovld agent-setup codex --status-line` does the same for Codex 0.171+: it turns on
  the experimental `tui_extensions_statusline` feature and selects the Overlord
  plugin's status line provider (`overlord` / `overlord_status_line`) in
  `~/.codex/config.toml`, only when no provider is selected and the feature is not
  turned off. The provider replaces Codex's built-in footer, so it keeps the model,
  folder and context left and adds the segment from
  `ovld status-line --agent codex --ui-tree --native-session-id <thread id>`. A
  thread binds through the native-session index, which `ovld protocol attach` writes
  from `CODEX_SESSION_ID` and the app-server sidecar writes for its thread. Choose
  another provider in `/statusline` to turn it off.
- Set `OVLD_HOME=/some/writable/dir` if the default `~/.ovld` is not writable in
  your container; it relocates the entire CLI data directory.
- Interactive `ovld auth login` / `ovld config set` (no args) and `ovld setup`
  require a TTY; use the env vars and explicit flags above in their place.

### Coordinate agents

A coordinating agent can launch objectives and exchange private messages with
the workers it launched. All agents under one login are one trust zone. The
full guide, including limits, is
[Coordinate agents across conversations](../docs/src/content/docs/agent-coordination.mdx).

```bash
# Coordinator: open (the key is cached, never printed), launch, then wait for mail.
ovld protocol open-orchestration --mission-id coo:123 --operation-id open-1
ovld protocol launch-objectives --mission-id coo:123 --orchestration-id <id> \
  --objectives-file objectives.json --operation-id launch-1
ovld protocol inbox --mission-id coo:123 --orchestration-id <id> --wait-for 900

# Worker: ask a blocking question (example text), then escalate it to a person
# with `ask --blocking-message-id` if no answer arrives within 15 minutes.
echo "Example question" | ovld protocol send-message --mission-id coo:123 \
  --operation-id q-1 --to orchestrator --kind question --blocking --body-file -
ovld protocol ask --mission-id coo:123 --session-key <key> --blocking-message-id <messageId>
```

`inbox --wait-for` makes no model calls and exits `0` on mail, `2` on timeout
and `1` on error. Fit it to the host: under `claude -p` pass a Bash `timeout` at
least as long as the wait (960000 ms for 900 seconds), and in Claude cloud keep
it at 1800 seconds or less. Interactive Claude Code, Latch and terminals have no
limit. A wait the host stopped is not a timeout: it acknowledged nothing, so run
`inbox` once without a wait and wait again. A lost coordinator key is reissued by the owner in the web
app; the new key is passed with `--coordinator-key-file -`. Operators can turn
off new coordination with `OVERLORD_COORDINATION_DISABLED=true` on the backend
and Claude cloud alerts with `OVERLORD_CLAUDE_WAKE_DISABLED=true` on the backend
or the Mac runner.

### What requires the backend

These commands work without a backend: `ovld help`, `ovld version`,
`ovld update`, `ovld config ...`, `ovld prune`, and connector setup/inspection commands that only touch local
files. `ovld update --check` compares the installed package version with the latest
published npm version, and `ovld update` upgrades the global `overlord-cli`
install through npm. Commands that read or mutate Overlord state — projects, missions,
protocol calls, runner queue operations, and launch context assembly — call the
configured backend URL.

`ovld runner` is still local in the important sense: it claims work through the
backend API, then spawns the selected agent process on your machine in the
resolved project directory. The queue state remains in the backend.

## For Developers

### Contract Components

This module is the developer-facing home for three components defined in
[`contract/CONTRACT.md`](https://github.com/cooperativ-labs/Overlord/blob/main/contract/CONTRACT.md):

| Component      | Stable id  | What it owns                                                                                                                                                                        |
| -------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI Layer      | `cli`      | Management command names/shapes, project linking & discovery, config file locations (`overlord.toml`, `.overlord/project.json`), human-readable output conventions                  |
| Protocol Layer | `protocol` | `ovld protocol` subcommands and flags, session lifecycle (`attach → (update\|heartbeat)* → (ask\|deliver)`), context-assembly format, delivery payload + declared-path recording |
| Runner Layer   | `runner`   | `execution_requests` queue claiming and launch, working-directory resolution, `ovld runner` commands, execution-target selection                                                    |

These stay distinct components in the contract (separate interaction surfaces
and ownership). They are grouped into one developer module because they are all
the `ovld` command surface and tend to be worked on together.

### Documentation

Requirements and behavior specs are colocated in this module's
[`docs/`](https://github.com/cooperativ-labs/Overlord/tree/main/cli/docs) folder (see the root [README](https://github.com/cooperativ-labs/Overlord/blob/main/README.md#modules) for the
colocation convention):

- [01 — Command Reference](https://github.com/cooperativ-labs/Overlord/blob/main/cli/docs/01-command-reference.md): exhaustive tables of `ovld` commands, subcommands, and flags.
- [03 — Agent Protocol](https://github.com/cooperativ-labs/Overlord/blob/main/cli/docs/03-agent-protocol.md): `ovld protocol` lifecycle, context assembly, updates, delivery, attachments.
- [04 — Runner and Launch Execution](https://github.com/cooperativ-labs/Overlord/blob/main/cli/docs/04-runner-and-launch-execution.md): execution requests, local runner, launch command generation, auto-advance.
- [06 — Core Domain and Lifecycle](https://github.com/cooperativ-labs/Overlord/blob/main/cli/docs/06-core-domain-and-lifecycle.md): projects, missions, objectives, sessions, events, statuses, state transitions.
- [11 — Review, Artifacts, and Change Tracking](https://github.com/cooperativ-labs/Overlord/blob/main/cli/docs/11-review-artifacts-and-change-tracking.md): delivery review records, artifacts, objective-ledger evidence, and declared paths.
- [Test Plan](https://github.com/cooperativ-labs/Overlord/blob/main/cli/docs/testing.md): test plan for the `cli`, `protocol`, and `runner` components — management commands, protocol lifecycle/attach-shape/validation conformance, runner queue atomicity, and surface smoke tests. Part of the root [TEST_PLAN.md](https://github.com/cooperativ-labs/Overlord/blob/main/TEST_PLAN.md).

### Code & Tests

The packaged CLI lives in this module as a self-contained Yarn sub-project:

```bash
yarn cli:build:prod       # tsc emit + esbuild bundle to cli/dist/index.js
yarn test:cli             # unit + subprocess smoke tests
yarn cli:pack:prod        # produce an installable tarball
node cli/bin/ovld.mjs version
```

Layout:

```
cli/
  bin/ovld.mjs            # published bin entry (imports bundled dist/index.js)
  src/                    # TypeScript implementation
  scripts/build.mjs       # tsc emit for tests + esbuild bundle for runtime
  dist/                   # build output (gitignored; index.js is self-contained)
  test/                   # colocated tests, including cli/test/e2e/
  package.json            # bin map, build scripts, pack metadata
```

The CLI ships command parsing, config/auth onboarding, connector setup, backend
client calls, and local runner/agent launch logic. Run `yarn cli:build:prod` before using
the compiled CLI (`node cli/bin/ovld.mjs …`).

### In-repo build vs installed CLI

Project-management work (`ovld protocol attach/update/deliver`, mission creation,
launching) uses the **installed** `ovld` so those calls hit the installed
Desktop instance and real mission data. Bare `ovld` on `PATH` always resolves to
the global install — keep it that way.

The two builds also choose their env profile by origin (`detectCliEnvProfile`):
the **installed** CLI (under `node_modules`) runs as **production** — it never
auto-loads `.env.local` or reads `OVERLORD_BACKEND_URL_DEV`, even when invoked
inside this repo — while the **source** build (`node cli/bin/ovld.mjs`, `yarn
ovld:dev`, the test harness) runs as **development** and reads `.env.local`. So
in-repo dev work must go through the source build, never bare `ovld`.

Testing in-repo CLI/Desktop changes must never touch the installed instance
(`~/.ovld`, `:4310`). Copy `.env.local.example` to `.env.local` so source
workflows use a repo-local dev home (`database/.local/dev-home`) and API on
`:4320` while Desktop keeps `~/.ovld` and `:4310`.

- `yarn dev` / `yarn db:*` / `yarn ovld:dev` read `.env.local` and share the
  persistent in-repo dev instance.
- `yarn test` runs under `scripts/with-ovld-home.mjs` with a throwaway temp
  home so tests never read or write `~/.ovld` or the dev-home database.

For a one-off isolated shell without `.env.local`:

```bash
export OVLD_HOME="$(mktemp -d)"
export OVERLORD_WEB_PORT=4320
export OVERLORD_BACKEND_URL_DEV=http://127.0.0.1:4320
yarn workspace @overlord/webapp start
node cli/bin/ovld.mjs doctor
```

**Never `yarn link` / `npm link` the workspace CLI** (there is deliberately no
`load:cli` script): linking shadows the global `ovld`, so `ovld protocol` calls
would run untested working-tree code against your real mission data.

### Interaction Boundaries

Per the contract, the CLI/protocol/runner surfaces reach persistence only
through the configured **REST/backend API** — never direct table writes.
See the Interaction Surfaces section of [`contract/architecture.md`](https://github.com/cooperativ-labs/Overlord/blob/main/contract/architecture.md) before
making any cross-module change.
