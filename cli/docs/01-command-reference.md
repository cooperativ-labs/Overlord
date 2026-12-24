# CLI Command Reference

Exhaustive reference for the `ovld` command surface. Primary command name is `ovld` (alias: `overlord`; the npm package is `overlord-cli`).

For behavioral specs and acceptance criteria, see the other docs in this folder. For protocol workflow guidance, run `ovld protocol help`.

**Output conventions**

| Surface              | Default output                                                            | Machine-readable         |
| -------------------- | ------------------------------------------------------------------------- | ------------------------ |
| Management commands  | Human text                                                                | Pass `--json`            |
| Protocol subcommands | JSON on stdout                                                            | Default (no flag needed) |
| Session keys         | `SESSION_KEY=…` on stderr after attach, connect, prompt, resume-follow-up | Same                     |

**Global environment variables** (fallbacks when flags are omitted)

| Variable                                                         | Used by                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OVERLORD_USER_TOKEN`, `OVLD_USER_TOKEN`, `USER_TOKEN`           | Backend auth (checked in that order)                                                                                                                                                                        |
| `OVERLORD_BACKEND_URL`, `OVERLORD_BACKEND_URL_DEV`               | Backend URL resolution                                                                                                                                                                                      |
| `OVERLORD_EXECUTION_REQUEST_ID`                                  | `protocol attach` (links to runner request)                                                                                                                                                                 |
| `OVERLORD_OBJECTIVE_ID`                                          | `protocol attach` (pins to this objective display id)                                                                                                                                                       |
| `OVERLORD_DEVICE_FINGERPRINT`                                    | Optional stable execution-target identity. When set (e.g. by AgentPod for a host environment), every process/container reuses that target instead of deriving a new fingerprint from the ephemeral hostname |
| `OVERLORD_DEVICE_LABEL`                                          | Optional override for this machine's execution-target display name (defaults to hostname). Does not change the fingerprint unless `OVERLORD_DEVICE_FINGERPRINT` is also set                                 |
| `SESSION_KEY`                                                    | Protocol commands that require `--session-key` (also cached per working directory + mission)                                                                                                                |
| `OVLD_HOME`                                                      | Relocate `~/.ovld` credentials and config                                                                                                                                                                   |
| `OVERLORD_WEB_HOST`, `OVERLORD_WEB_PORT`, `OVERLORD_SQLITE_PATH` | `ovld serve` defaults                                                                                                                                                                                       |

---

## General

| Command        | Description                                                                                       | Positional args | Flags                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------- |
| `ovld`         | Same as `ovld help`                                                                               | —               | —                                                                         |
| `ovld help`    | Print top-level command summary                                                                   | —               | —                                                                         |
| `ovld version` | Print installed CLI version                                                                       | —               | `--json`                                                                  |
| `ovld update`  | Check for or install the latest published `overlord-cli` via npm                                  | —               | `--check` (compare only), `--force` (install even when current), `--json` |
| `ovld init`    | Create or point `overlord.toml` at the local backend                                              | —               | `--json`                                                                  |
| `ovld serve`   | Boot the web/REST server (repo/local backend package; not in published npm workflow)              | —               | `--host <h>`, `--port <p>`, `--db <path>`, `--json`                       |
| `ovld doctor`  | Validate backend reachability, connector installs, agent binaries, credentials sync-root warnings | —               | `--json`                                                                  |
| `ovld prune`   | Clean `.overlord/tmp` in the current directory and reclaim `disposable/` contents after a confirmed CLI delivery; keeps exported session temp roots, shared harness files, and sockets | —               | `--force` (remove protected paths too; can disrupt open sessions), `--json` |
| `ovld contract check <manifest-path>` | Validate a `conformance-manifest.yaml` against the contract schema | `manifest-path` | `--json` |

---

## Auth and configuration

| Command                       | Description                                                                                                                                                           | Positional args            | Flags                                                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ovld auth login`             | Configure backend (interactive if unset), then log in                                                                                                                 | —                          | `--token <out_…>` (USER_TOKEN login), `--json`                                                                                                               |
| `ovld auth status`            | Show backend URL and login status                                                                                                                                     | —                          | `--json`                                                                                                                                                     |
| `ovld auth repair`            | Reconcile stored credentials with the backend after an auth/session failure; deletes a stale `auth.json` and re-runs login when needed (a no-op on a healthy session) | —                          | `--json`                                                                                                                                                     |
| `ovld config list`            | Show resolved local configuration                                                                                                                                     | —                          | `--json`                                                                                                                                                     |
| `ovld config get <key>`       | Print one config key (`backend`, `backend_mode`, `backend_url`, `web_host`, `web_port`, `default_agent`)                                                              | `key` (default: `backend`) | `--json`                                                                                                                                                     |
| `ovld config set`             | Interactive backend selector (local or cloud)                                                                                                                         | —                          | `--json`                                                                                                                                                     |
| `ovld config set local [url]` | Point at a local backend URL (default `http://127.0.0.1:4310`)                                                                                                        | `url` (optional)           | `--json`, `--url <url>` (alternate value source)                                                                                                               |
| `ovld config set cloud <url>` | Point at a hosted backend URL                                                                                                                                         | `url` (required)           | `--json`                                                                                                                                                     |
| `ovld setup`                  | Interactive first-run: backend, auth, connectors, terminal profile                                                                                                    | —                          | `--json`                                                                                                                                                     |
| `ovld user-token create`      | Mint a USER_TOKEN (secret printed once)                                                                                                                               | `label` (or use flag)      | `--label <l>` (required), `--expires-in <duration>` (e.g. `90d`, `12w`, `3mo`, `6h`, `1y`), `--no-expiry`, `--scope` (`full`, `mission-lifecycle`, `project-automation`), `--project <id-or-name>` (repeatable; required for, and only valid with, `project-automation`), `--json` |
| `ovld user-token list`        | List tokens (never shows secrets)                                                                                                                                     | —                          | `--json`                                                                                                                                                     |
| `ovld user-token revoke`      | Revoke a token immediately                                                                                                                                            | `id`                       | `--id <id>`, `--json`                                                                                                                                        |
| `ovld user-token rename`      | Rename a token without rotating it                                                                                                                                    | `id`, `label`              | `--id <id>`, `--label <l>`, `--json`                                                                                                                         |

---

## Connectors

| Command                    | Description                                                                             | Positional args | Flags                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------- |
| `ovld agent-setup`         | List installable agent connectors                                                       | —               | `--json`                                                                      |
| `ovld agent-setup <agent>` | Install or repair one connector (e.g. `claude`, `codex`, `cursor`, `pi`, `antigravity`) | `agent`         | `--dry-run`, `--home <path>`, `--export <dir>` (Codex package only), `--json` |
| `ovld agent-setup all`     | Install or repair all supported connectors                                              | —               | `--dry-run`, `--home <path>`, `--json`                                        |
| `ovld agent-setup claude\|codex --status-line` | Also show the bound mission and objective in the agent's status line; never replaces an existing status line (Codex 0.171+) | `agent` | `--status-line` |
| `ovld status-line`         | Print a harness session's bound mission, objective, and state for a status line; prints nothing when unbound | —               | `--agent <key>` (required), `--payload-file -`, `--native-session-id <id>`, `--ui-tree`, `--json` |
| `ovld models catalog`      | Read the effective agent and model catalog as JSON                                      | —               | `--project-id <id\|slug\|name>`, `--workspace-id <id\|slug\|name>`            |
| `ovld models [codex]`      | List the Codex models and reasoning efforts this machine supports (live from `codex app-server`; bundled defaults when Codex is unreachable); `--sync` offers them in the workspace model picker | `codex` (optional) | `--provider <id>`, `--sync`, `--workspace-id <id>`, `--json` |

---

## Organizations

| Command          | Description                                                                                                                                                                                            | Positional args | Flags                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ovld org-setup` | One-time organization + first-workspace onboarding for an authenticated profile with zero workspace memberships. Shares `POST /api/onboarding` with the web onboarding screen, so the two can't drift. | —               | `--org-name <name>` (required), `--workspace-name <name>` (default: `general`), `--workspace-slug <slug>`, `--logo <path>`, `--no-input`, `--if-needed`, `--json` |

Prompts interactively for omitted fields on a TTY; `--no-input` fails fast instead. `--if-needed` exits `0` as a no-op once the caller already belongs to an organization, so pod/CI bootstrap scripts can call it unconditionally. A failed `--logo` upload is a warning, not a rollback — the organization is still created. Note: mission `displayId`s (`<slug>:<sequence>`) are unique per workspace, not globally, once more than one organization exists.

---

## Projects

| Command               | Description                                                | Positional args | Flags                                                                                                                                                                               |
| --------------------- | ---------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ovld create-project` | Create a project and optionally link the current directory | —               | `--name <name>` (required), `--directory <path>`, `--no-directory`, `--json`                                                                                                        |
| `ovld add-cwd`        | Link a checkout directory to a project                     | —               | `--directory <path>` (default: cwd), `--project-id <id-or-name>`, `--key <resourceKey>`, `--primary` (`true`, `false`) (default: true), `--access` (`read`, `read_write`), `--workspace-resource-id <id>`, `--json` |
| `ovld add-url`        | Add or update a remote Git source on a project             | —               | `--url <git-url>` (required), `--project-id <id-or-name>` (required), `--key <resourceKey>`, `--primary` (`true`, `false`), `--access` (`read`, `read_write`), `--workspace-resource-id <id>`, `--json`             |

When `--project-id` is omitted on `ovld add-cwd` on an interactive terminal, the CLI prompts to pick a project. Non-interactively it uses the first available project. `--workspace-resource-id` links the resource to the shared workspace identity another project's resource reports (`workspaceResourceId`); omitted, the resource gets its own.

---

## Execution targets

| Command       | Description                                  | Positional args                           | Flags                                                    |
| ------------- | -------------------------------------------- | ----------------------------------------- | -------------------------------------------------------- |
| `ovld add-et` | Announce this machine as an execution target | `"<name>"` (optional; alias for `--name`) | `--name <name>`, `--workspace-id <id-or-name>`, `--json` |

`ovld add-et` registers the current machine as an execution target up front, without waiting for a launch, claim, or resource link to provision it as a side effect. The backend identifies the machine from the CLI's device headers and provisions (or reuses, idempotently) its `local` execution target; `--name` sets the target's display label. Re-running with a new `--name` renames the same target.

Registration is workspace-scoped and "parentless" (no project/mission identifies the workspace). When you belong to exactly one workspace it registers there; pass `--workspace-id <id-or-name>` to choose. If you belong to more than one workspace and omit `--workspace-id`, the command lists your workspaces and asks you to re-run with one selected (JSON callers receive `{ "status": "workspace_selection_required", "workspaces": [...] }`).

---

## Missions (human commands)

| Command                     | Description                                                             | Positional args                 | Flags                                                                                                                                                                                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ovld create`               | Create a draft mission                                                  | `"<instructions>"`              | `--objective-instructions <text>`, `--objectives-json <json>`, `--objectives-file <path\|->`, `--title <text>`, `--objective-summary <text>`, `--project-id <id>`, `--resource <key>`, `--objective-agent <id>`, `--objective-model <id>`, `--objective-reasoning-effort <level>`, `--auto-advance`, `--no-auto-advance`, `--json`                 |
| `ovld inbox create`         | Create a private, account-owned unassigned task capture (one objective) | —                               | `--title <text>` (required), `--objective <text>` (required), `--json`                                                                                                                                                                                                                  |
| `ovld prompt`               | Create a mission and attach a session                                   | `"<instructions>"`              | `--objective-instructions <text>`, `--objectives-json <json>`, `--objectives-file <path\|->`, `--title <text>`, `--objective-summary <text>`, `--project-id <id>`, `--resource <key>`, `--agent <id>`, `--objective-agent <id>`, `--objective-model <id>`, `--objective-reasoning-effort <level>`, `--auto-advance`, `--no-auto-advance`, `--json` |
| `ovld attach`               | Queue an agent for a mission (does not spawn locally)                   | `missionId`, `agent` (optional) | `--mission-id <id>`, `--objective-id <id>`, `--agent <id>`, `--model <id>`, `--thinking <level>`, `--json`                                                                                                                                                                              |
| `ovld missions list`        | List missions (tab-separated human output)                              | —                               | `--query <text>`, `--status <csv>` (status TYPES, not project status names), `--project-id <id>`, `--limit <n>`, `--json`                                                                                                                                                               |
| `ovld statuses list`        | List one project's board columns (key, name, type, position, flags)     | —                               | `--project-id <id\|slug\|name>` (required), `--json`                                                                                                                                                                                                                                    |
| `ovld mission context`      | Print assembled mission context                                         | `missionId`                     | `--json`                                                                                                                                                                                                                                                                                |
| `ovld mission events`       | List mission events                                                     | `missionId`                     | `--json`                                                                                                                                                                                                                                                                                |
| `ovld mission deliveries`   | List delivery-related events                                            | `missionId`                     | `--json`                                                                                                                                                                                                                                                                                |
| `ovld mission artifacts`    | List mission artifacts                                                  | `missionId`                     | `--json`                                                                                                                                                                                                                                                                                |
| `ovld mission file-changes` | List the mission-wide changed-file page (`MissionFileChangesDto`)       | `missionId`                     | `--json`                                                                                                                                                                                                                                                                                |

`ovld create` and `ovld prompt` print the corresponding Protocol response as JSON. With no
`--project-id`, both use the first accessible project. `ovld prompt` prints its session key to stderr.

---

## Launch

| Command       | Description                                                                                                                                                             | Positional args | Flags                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ovld launch` | Spawn an agent locally with assembled mission context; without `--objective-id` it picks the objective unpinned `attach` would, and refuses when two are equally active | `agent`         | `--mission-id <id>` (required unless `--objective-id` is a display id), `--objective-id <id>`, `--working-directory <path>`, `--model <id>`, `--thinking <level>`, `--branch <name>`, `--no-worktree`, `--pre-command <wrapper>`, `--terminal <launcher>`, `--no-terminal`, `--flag <name-or-name=value>` (repeatable passthrough; e.g. `--flag --permission-mode=auto`), `--dry-run`, `--json` |

`--terminal` accepts built-in names (`Terminal`, `iTerm2`) or a prefix command (e.g. `open -a Ghostty --args`). When omitted, the stored terminal profile is used.

---

## Runner

| Command                                          | Description                                                                                                                                                                                                                                                         | Positional args                                         | Flags                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `ovld runner once`                               | Claim and launch at most one queued execution request                                                                                                                                                                                                               | —                                                       | `--project-id <id>`, `--branch <name>`, `--no-worktree`, `--terminal <launcher>`, `--no-terminal`, `--dry-run`, `--json` |
| `ovld runner start`                              | Foreground runner: the supervisor loop without service state                                                                                                                                                                                                        | —                                                       | `--project-id <id>`, `--branch <name>`, `--no-worktree`, `--terminal <launcher>`, `--no-terminal`, `--dry-run`, `--json` |
| `ovld runner status`                             | Show runner identity and visible queue                                                                                                                                                                                                                              | —                                                       | `--json`                                                                       |
| `ovld runner clear`                              | Clear one active execution request                                                                                                                                                                                                                                  | `objectiveId` (UUID or display id such as `coo:8.k7xm`) | `--objective-id <id>`, `--project-id <id>`, `--json`                           |
| `ovld runner clear-all`                          | Clear every active request visible to the runner                                                                                                                                                                                                                    | —                                                       | `--project-id <id>`, `--json`                                                  |
| `ovld runner supervise`                          | Long-lived adaptive-polling loop for the persistent runner service; delegates each poll to the same claim-and-launch path as `ovld runner once`                                                                                                                     | —                                                       | `--json`                                                                       |
| `ovld runner service install`                    | Register and (by default) start the OS-level persistent runner service. Idempotent: rewrites an already-installed LaunchAgent/unit (macOS ProcessType Interactive + PATH prefix). App auto-update does not rewrite the plist — re-run install on existing machines. | —                                                       | `--no-start`, `--json`                                                         |
| `ovld runner service start` / `stop` / `restart` | Control the registered persistent runner service                                                                                                                                                                                                                    | —                                                       | `--json`                                                                       |
| `ovld runner service status`                     | Show installed/running state, macOS publisher attribution, the CLI path and version the service runs, launchd ProcessType, backend, last heartbeat/launch, and poll interval. Nags when ProcessType is still Background or PATH is still Electron's sanitized snapshot. | —                                                       | `--json`                                                                                                                 |
| `ovld runner service uninstall`                  | Remove the OS-level persistent runner service                                                                                                                                                                                                                       | —                                                       | `--json`                                                                       |

The persistent runner service runs `ovld runner supervise` under a macOS `launchd`
LaunchAgent (`io.overlord.runner`) or a Linux `systemd --user` unit
(`overlord-runner.service`). On macOS the agent is `ProcessType=Interactive` so
Apple Events to Terminal/iTerm are not App-Napped; `ovld runner service install`
rewrites an already-installed plist (required after ProcessType/PATH changes —
app auto-update respawns the process but does not rewrite ProcessType or PATH). It stores local diagnostic
state in `~/.ovld/runner-service.json`. Windows is not yet supported; use
`ovld runner start` for a foreground runner there. Service definition files embed
a captured environment snapshot including the user token, so they are written
owner-only (mode `0600`).

---

## Changes

| Command               | Description                                                                                            | Positional args | Flags                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------ | --------------- | -------------------------------------------------------------- |
| `ovld changes status` | Show changed files; with `--objective-id`, the server objective read (filtered before the 200-row cap) | —               | `--mission-id <id>` or display `--objective-id <id>`, `--json` |

---

## Requests

Agent requests surface here for a human to answer: a blocking question or choice opened by an attached agent's `ovld protocol ask`, or an approval raised by a Codex app-server session (see [agent-session](#agent-session)). Questions and choices are answerable while the mission has a live Latch terminal session; an approval is answered with `--decision allow|deny`, only by the member who launched the session; the resolve response reports `delivery.stage` separately from `resolved`, and redelivery after a failed delivery is in the web app only.

| Command                      | Description                                                                         | Positional args | Flags                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------- |
| `ovld requests`              | List open and recent agent decisions, optionally scoped to one mission or objective | —               | `--mission-id <id>`, `--objective-id <id>` (a display id supplies the mission), `--json` |
| `ovld requests resolve <id>` | Answer a held decision                                                              | `id`            | `--revision <n>` (required), `--decision <allow\|deny\|ask>` (required), `--text <text>` |

---

## Agent session

Use `ovld agent-session capabilities` to read the local catalog and `ovld agent-session attach` to open a terminal on a running Codex app-server session. The launcher starts the control-plane sidecar.

| Command                                               | Description                                                                                  | Positional args    | Flags                                                                                                                                                                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ovld agent-session capabilities [<agent>]`           | Print the fixture-backed capability descriptor (compiled catalog, no network/filesystem I/O) | `agent` (optional) | `--json`                                                                                                                                                                                  |
| `ovld agent-session sidecar --agent codex-app-server` | Drive the private Codex app server in app-server mode                                        | —                  | `--socket <path>`, `--thread-id <id>`, `--prompt-file <path>`, `--working-directory <dir>`, `--model <m>`, `--effort <e>`, `--approval-policy <p>`, `--sandbox <s>`, `--codex-bin <path>` |
| `ovld agent-session attach`                           | Open the Codex TUI on a running Codex app-server session on this machine                     | —                  | `--objective-id <ref>`, `--channel-id <id>`, `--wait-ms <ms>` |

See `connectors/docs/` and `docs/src/content/docs/docs-for-agents/agent-sessions.mdx` for per-harness observation and decisions behavior.

---

## Protocol (`ovld protocol <subcommand>`)

Protocol commands return JSON on stdout by default. Run `ovld protocol help` for workflow instructions and payload shapes.

### Common protocol flags

| Flag                   | Description                                                                                                                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--mission-id <id>`    | Mission display id (e.g. `coo:8`) or UUID. Optional when `--objective-id` is a display id                                                                                                                   |
| `--objective-id <id>`  | Objective UUID or display id (e.g. `coo:8.k7xm`). Accepted anywhere `--mission-id` is; a display id supplies the mission on its own. Auto-filled from `OVERLORD_OBJECTIVE_ID` on session-scoped subcommands |
| `--session-key <key>`  | Session key from attach, connect, prompt, or resume-follow-up                                                                                                                                               |
| `--agent <identifier>` | Agent identifier (default: `unknown`)                                                                                                                                                                       |
| `--model <identifier>` | Model identifier                                                                                                                                                                                            |

File-backed payloads: any `-*-json` flag has a paired `-*-file <path>` flag (use `-` for stdin). Only one `-*-file -` per invocation. Inline JSON larger than ~8 KB is rejected — use file/stdin instead.

Addressing: an objective **display** id names its parent mission (`coo:8.k7xm` → `coo:8`), so `ovld protocol update --objective-id coo:8.k7xm --summary "..."` needs no `--mission-id`. An objective **UUID** names no mission and still needs one. This is how an agent reconnects to a mission running more than one objective, where `--mission-id` alone cannot identify a unit of execution. `update-objective` and `discuss-objective` never inherit `OVERLORD_OBJECTIVE_ID`.

### Protocol subcommands

An objective display ID supplied via `--objective-id` includes the parent
mission ID. When addressing an objective by UUID, pass `--mission-id` as well
if the command needs mission scope. Run `ovld protocol <subcommand> --help` for
value formats, conditional requirements, and examples.

<!-- BEGIN GENERATED PROTOCOL FLAGS -->
| Subcommand | Required flags | Optional flags |
| --- | --- | --- |
| `ack` | `--mission-id`, `--message-ids-json` or `--message-ids-file` | `--objective-id`, `--session-key`, `--coordinator-key`, `--coordinator-key-file`, `--orchestration-id` |
| `action-items` | — | `--project-id`, `--workspace-id`, `--mission-id`, `--objective-id`, `--filter`, `--limit`, `--offset` |
| `add-artifact` | `--type`, `--label` | `--mission-id`, `--session-key`, `--objective-id`, `--content-text`, `--content-text-file`, `--external-url` |
| `add-objectives` | `--objectives-json` or `--objectives-file` | `--session-key`, `--agent`, `--mission-id`, `--objective-id`, `--auto-advance`, `--no-auto-advance`, `--objective-agent`, `--objective-model`, `--objective-reasoning-effort` |
| `agent-catalog` | — | `--workspace-id`, `--project-id` |
| `announcement-flag-claim` | `--session-key`, `--claim-id`, `--expected-revision`, `--target-commit`, `--reason`, `--evidence-path` | `--mission-id`, `--objective-id`, `--evidence-field`, `--observed-version`, `--convention`, `--repository-rule`, `--repository-rule-file`, `--connection-method` |
| `announcement-list` | `--session-key`, `--target-branch` | `--mission-id`, `--objective-id`, `--resource-key`, `--limit`, `--offset`, `--connection-method` |
| `announcement-post` | `--session-key`, `--target-branch`, `--rule`, `--expected-change` or `--expected-change-file` | `--mission-id`, `--objective-id`, `--resource-key`, `--expected-decision`, `--expected-decision-file`, `--version-claim`, `--version-claims-json`, `--version-claims-file`, `--adr-claim`, `--adr-claims-json`, `--adr-claims-file`, `--client-request-id`, `--connection-method` |
| `announcement-reply` | `--session-key`, `--announcement-id`, `--body` or `--body-file` | `--mission-id`, `--objective-id`, `--claim-id`, `--replying-to-reply-id`, `--client-request-id`, `--connection-method` |
| `announcement-show` | `--session-key`, `--announcement-id` | `--mission-id`, `--objective-id`, `--limit`, `--offset`, `--connection-method` |
| `announcement-update` | `--session-key`, `--announcement-id`, `--expected-revision` | `--mission-id`, `--objective-id`, `--rule`, `--expected-change`, `--expected-change-file`, `--expected-decision`, `--expected-decision-file`, `--clear-expected-decision`, `--version-claim`, `--version-claims-json`, `--version-claims-file`, `--adr-claim`, `--adr-claims-json`, `--adr-claims-file`, `--claim-updates-json`, `--claim-updates-file`, `--close`, `--close-note`, `--connection-method` |
| `answer-request` | `--request-id`, `--expected-revision`, `--option-id` or `--text` | — |
| `ask` | `--session-key`, `--question` or `--question-file` or `--blocking-message-id` | `--options-json`, `--options-file`, `--no-free-text`, `--mission-id`, `--objective-id` |
| `attach` | — | `--agent`, `--model`, `--external-session-id`, `--mission-id`, `--session-key`, `--execution-request-id`, `--mailbox-successor-json`, `--mailbox-successor-file`, `--execution-target-id`, `--session-channel-id`, `--objective-id`, `--capture-binding`, `--connection-method` |
| `attachment-download-url` | `--attachment-id` | `--mission-id`, `--objective-id`, `--output` |
| `attachment-list` | — | `--mission-id`, `--objective-id` |
| `auth-status` | — | `--workspace-id`, `--mission-id`, `--objective-id`, `--session-key` |
| `capture-change` | `--agent`, `--objective-id` | `--mission-id` |
| `changes` | `--objective-id` | `--mission-id`, `--session-key` |
| `close-items` | `--session-key`, `--close-items-json` or `--close-items-file` | `--mission-id`, `--objective-id` |
| `close-orchestration` | `--mission-id`, `--coordinator-key` or `--coordinator-key-file` | `--orchestration-id` |
| `connect` | — | `--mission-id`, `--objective-id`, `--agent`, `--external-session-id` |
| `create` | — | `--title`, `--resource`, `--objectives-json`, `--objectives-file`, `--workspace-id`, `--project-id`, `--unassigned-to-project`, `--agent`, `--assigned-to`, `--session-key`, `--auto-advance`, `--no-auto-advance`, `--objective-agent`, `--objective-model`, `--objective-reasoning-effort`, `--objective-instructions`, `--objective-instructions-file`, `--objective-summary`, `--objective-summary-file` |
| `create-project` | `--name` | `--workspace-id`, `--description`, `--slug` |
| `create-run-queue` | `--name` | `--project-id`, `--objective-id`, `--mission-id` |
| `delete-missions` | `--mission-ids-json` or `--mission-ids-file`, `--confirm` | — |
| `delete-objectives` | `--objective-ids-json` or `--objective-ids-file`, `--confirm` | — |
| `delete-run-queue` | `--queue` | `--project-id`, `--objective-id`, `--mission-id`, `--move-entries-to` |
| `deliver` | `--session-key` | `--summary`, `--summary-file`, `--artifacts-file`, `--mission-id`, `--objective-id`, `--artifacts`, `--declared-paths-json`, `--declared-paths-file`, `--payload-json`, `--payload-file`, `--verification-summary`, `--follow-up-notes`, `--paths`, `--paths-file`, `--mission-summary-file`, `--operation-id`, `--report-draft-json`, `--report-draft-file`, `--expected-draft-revision`, `--new-operation`, `--retry-operation` |
| `delivery-receipt` | `--delivery-id` or `--operation-id` | `--objective-id`, `--mission-id`, `--operation-kind` |
| `delivery-summary-context` | `--mission-id` | `--objective-id`, `--delivery-id`, `--publication-id`, `--session-key`, `--connection-method` |
| `dequeue-objective` | `--objective-id` | `--mission-id`, `--project-id` |
| `discover-project` | — | `--directory`, `--project-id`, `--workspace-id` |
| `discuss-objective` | — | `--mission-id`, `--objective-id` |
| `heartbeat` | `--session-key` | `--mission-id`, `--objective-id`, `--phase`, `--percent`, `--note` |
| `hook-event` | `--hook-type` | `--prompt`, `--prompt-file`, `--mission-id`, `--objective-id`, `--session-key`, `--external-session-id`, `--turn-index`, `--interrupt-source`, `--interrupt-reason`, `--interrupt-via`, `--agent`, `--payload-file`, `--hook-output` |
| `inbox` | `--mission-id` | `--objective-id`, `--session-key`, `--coordinator-key`, `--coordinator-key-file`, `--cursor`, `--limit`, `--wait-ms`, `--orchestration-id`, `--wait-for` |
| `launch-objective` | `--objective-id` | `--mission-id`, `--agent`, `--model`, `--reasoning-effort`, `--execution-target-id`, `--operation-id`, `--session-key`, `--notifications-json`, `--notifications-file`, `--coordinate`, `--coordinator-key`, `--coordinator-key-file`, `--orchestration-id` |
| `launch-objectives` | `--mission-id`, `--objectives-json` or `--objectives-file` | `--operation-id`, `--session-key`, `--notifications-json`, `--notifications-file`, `--coordinate`, `--coordinator-key`, `--coordinator-key-file`, `--orchestration-id` |
| `list-deliveries` | — | `--mission-id`, `--objective-id` |
| `list-execution-targets` | `--project-id` or `--mission-id` | `--objective-id` |
| `list-items` | — | `--project-id`, `--workspace-id`, `--mission-id`, `--objective-id`, `--kind`, `--query`, `--limit`, `--offset` |
| `load-context` | — | `--workspace-id`, `--mission-id`, `--execution-target-id`, `--objective-id` |
| `mission-card` | `--mission-id` | `--objective-id` |
| `mission-cards` | `--mission-ids-json` or `--mission-ids-file` or `--query` | `--view`, `--project-id`, `--workspace-id`, `--status`, `--limit` |
| `mission-items` | `--session-key` | `--mission-id`, `--objective-id`, `--limit`, `--offset` |
| `mission-run` | `--action` | `--mission-id`, `--objective-id`, `--objectives-json`, `--objectives-file`, `--reviews-json`, `--reviews-file`, `--parallelism`, `--run-id`, `--approve-review` |
| `mission-status` | — | `--mission-id`, `--objective-id`, `--cursor`, `--wait-ms`, `--coordinator-key`, `--coordinator-key-file`, `--orchestration-id` |
| `objective-changes` | — | `--mission-id`, `--objective-id`, `--connection-method` |
| `objective-queue` | — | `--project-id`, `--workspace-id`, `--mission-id`, `--objective-id` |
| `open-orchestration` | `--mission-id`, `--operation-id` | `--session-key`, `--notifications-json`, `--notifications-file`, `--return-coordinator-key` |
| `project-items` | `--session-key` | `--mission-id`, `--objective-id`, `--kind`, `--query`, `--path`, `--include-own-mission`, `--limit`, `--offset` |
| `project-missions` | `--project-id` | `--workspace-id`, `--section`, `--offset`, `--limit` |
| `prompt` | — | `--title`, `--resource`, `--objectives-json`, `--objectives-file`, `--workspace-id`, `--external-session-id`, `--project-id`, `--agent`, `--assigned-to`, `--session-key`, `--auto-advance`, `--no-auto-advance`, `--objective-agent`, `--objective-model`, `--objective-reasoning-effort`, `--objective-instructions`, `--objective-instructions-file`, `--objective-summary`, `--objective-summary-file` |
| `publish-delivery-summary` | `--mission-id`, `--operation-id` | `--objective-id`, `--delivery-id`, `--publication-id`, `--session-key`, `--payload-json`, `--payload-file`, `--connection-method`, `--new-operation`, `--retry-operation` |
| `queue-objective` | `--objective-id` | `--mission-id`, `--project-id`, `--queue`, `--after`, `--front`, `--position` |
| `read-context` | — | `--key`, `--limit`, `--mission-id`, `--objective-id` |
| `record-work` | — | `--objective`, `--title`, `--summary`, `--summary-file`, `--artifacts`, `--artifacts-file`, `--declared-paths-json`, `--declared-paths-file`, `--payload-json`, `--payload-file`, `--workspace-id`, `--agent`, `--session-key`, `--project-id`, `--assigned-to`, `--mission-summary-file`, `--operation-id`, `--new-operation`, `--retry-operation` |
| `register-target` | — | `--name`, `--workspace-id` |
| `reorder-objectives` | `--mission-id`, `--ordered-objective-ids-json` or `--ordered-objective-ids-file` | `--objective-id` |
| `reorder-project-run-queues` | `--ordered-queues-json` or `--ordered-queues-file` | `--project-id`, `--objective-id`, `--mission-id` |
| `reorder-run-queue` | `--queue`, `--ordered-entries-json` or `--ordered-entries-file` | `--project-id`, `--objective-id`, `--mission-id` |
| `report-draft` | `--session-key` | `--mission-id`, `--objective-id`, `--draft-id`, `--include-withdrawn` |
| `resolve-items` | `--close-items-json` or `--close-items-file` | — |
| `restore-items` | `--item-ids-json` or `--item-ids-file` | — |
| `resume-follow-up` | — | `--history-execution-request-id`, `--execution-target-id`, `--mission-id`, `--objective-id`, `--agent`, `--model`, `--external-session-id`, `--summary`, `--summary-file`, `--connection-method` |
| `retry-queue-entry` | `--objective-id` or `--entry` | `--project-id`, `--mission-id` |
| `run-queue` | — | `--project-id`, `--objective-id`, `--mission-id`, `--queue` |
| `search` | — | `--query`, `--status`, `--project-id`, `--resource-key`, `--date-field`, `--from`, `--to`, `--limit`, `--response-version`, `--entity-types`, `--objective-states`, `--matches-per-result`, `--reference`, `--cursor`, `--workspace-id` |
| `send-message` | `--mission-id`, `--operation-id`, `--to`, `--kind`, `--body` or `--body-file` | `--objective-id`, `--session-key`, `--coordinator-key`, `--coordinator-key-file`, `--in-reply-to`, `--needs-reply`, `--blocking`, `--orchestration-id` |
| `statuses` | `--project-id` | `--workspace-id` |
| `sync-changes` | `--session-key` | `--mission-id`, `--objective-id`, `--changes-json`, `--changes-file`, `--capture-json`, `--capture-file` |
| `thread` | `--mission-id`, `--thread-id` | `--objective-id`, `--session-key`, `--coordinator-key`, `--coordinator-key-file`, `--cursor`, `--limit`, `--orchestration-id` |
| `update` | `--session-key` | `--mission-id`, `--objective-id`, `--summary`, `--summary-file`, `--phase`, `--event-type`, `--payload-json`, `--payload-file`, `--external-url`, `--external-session-id`, `--declared-paths-json`, `--declared-paths-file`, `--paths`, `--paths-file`, `--begin-follow-up-work`, `--follow-up-intent`, `--report-draft-json`, `--report-draft-file` |
| `update-artifact` | `--artifact-id`, `--expected-revision` | `--mission-id`, `--objective-id`, `--label`, `--content-text`, `--content-text-file`, `--external-url` |
| `update-mission-due-date` | `--mission-id` | `--due-datetime`, `--clear-due-date` |
| `update-objective` | `--objective-id` | `--agent`, `--session-key`, `--mission-id`, `--title`, `--summary`, `--summary-file`, `--summary-request`, `--auto-advance`, `--no-auto-advance`, `--instruction-text`, `--instruction-text-file`, `--objective-agent`, `--objective-model`, `--objective-reasoning-effort`, `--expected-revision`, `--resource` |
| `update-run-queue` | `--queue` | `--project-id`, `--objective-id`, `--mission-id`, `--name`, `--pause`, `--resume` |
| `write-context` | `--key` | `--value`, `--value-json`, `--value-file`, `--mission-id`, `--objective-id` |
<!-- END GENERATED PROTOCOL FLAGS -->

| Subcommand                   | Description                                                                                                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action-items`               | Read what needs a person: open human actions and open question or choice requests across your projects, one project or one mission, blocking first                                                             |
| `add-artifact`               | Create a mission artifact mid-turn without delivering (same rules as REST POST)                                                                                                                                |
| `add-objectives`             | Append ordered objectives                                                                                                                                                                                      |
| `agent-catalog`              | Read the authorized workspace agent catalog                                                                                                                                                                    |
| `announcement-flag-claim`    | Retire an active claim with evidence from the target branch.                                                                                                                                                   |
| `announcement-list`          | List active announcements and claims on a board.                                                                                                                                                               |
| `announcement-post`          | Announce a contract change and optionally claim one or more versions or ADR numbers.                                                                                                                           |
| `announcement-reply`         | Reply to an active announcement or a reply in its thread.                                                                                                                                                      |
| `announcement-show`          | Read one announcement, every claim and a page of its thread.                                                                                                                                                   |
| `announcement-update`        | Edit or close your announcement and manage its claims.                                                                                                                                                         |
| `answer-request`             | Answer an open question or choice as the person, with the revision you read; refuses a stale revision or a request no session can receive                                                                      |
| `ask`                        | Blocking question that opens an answerable request; stop work after success. `--blocking-message-id` escalates your own blocking coordinator question after 15 minutes |
| `attach`                     | Start a mission session; returns full working context                                                                                                                                                          |
| `attachment-download-url`    | Get download URL for one attachment                                                                                                                                                                            |
| `attachment-list`            | List mission attachments                                                                                                                                                                                       |
| `auth-status`                | Machine-readable auth and backend readiness                                                                                                                                                                    |
| `capture-change`             | Local-only connector command: normalize a bounded raw callback with the connector codec and append successful native edit paths to the exact objective ledger                                                  |
| `changes`                    | Local-only read: drain every local ledger of one objective and return `LocalObjectiveChangesDto` (synced + pending paths, 200-row cap, capture/sync warnings; `coverage: unavailable` without a local session) |
| `close-items`                | Close 1–50 verified open items of any mission in the project as `done` or `dismissed` with a reason, without delivering                                                                                        |
| `connect`                    | Lightweight session (session key only)                                                                                                                                                                         |
| `create`                     | Create draft mission without attaching. Requires `--project-id`, or `--unassigned-to-project` for an account-owned inbox item; never inferred                                                                  |
| `create-project`             | Create a project in an authorized workspace.                                                                                                                                                                   |
| `create-run-queue`           | Create a named Run Queue in the project. Requires `project:update`, so a mission-lifecycle-scoped agent token cannot run this                                                                                  |
| `delete-missions`            | Confirmed bulk soft-delete of one to 100 missions (also soft-deletes their live child objectives); show every resolved target to the user before passing `--confirm`                                           |
| `delete-objectives`          | Confirmed bulk soft-delete of one to 100 objectives (also removes their live Run Queue membership); show every resolved target to the user before passing `--confirm`                                          |
| `delete-run-queue`           | Delete one Run Queue, optionally relocating the entries it still holds. Requires `project:update`                                                                                                              |
| `deliver`                    | Finish session; submit the required summary plus optional artifacts; automatically sync the objective ledger                                                                                                   |
| `delivery-receipt`           | Read the caller's own accepted deliver/record-work receipt (ADR 0075); needs no session key                                                                                                                    |
| `delivery-summary-context`   | Read the caller's own accepted delivery's mission-summary publication opportunity and a fresh baseline (ADR 0076)                                                                                              |
| `dequeue-objective`          | Remove one objective from the authoritative Run Queue                                                                                                                                                          |
| `discover-project`           | Resolve project from working directory or explicit id                                                                                                                                                          |
| `discuss-objective`          | Mark a draft objective submitted (does not start execution)                                                                                                                                                    |
| `heartbeat`                  | Liveness ping without creating a mission event                                                                                                                                                                 |
| `help`                       | Print protocol reference (this document's protocol section in long form)                                                                                                                                       |
| `hook-event`                 | Record connector lifecycle hook                                                                                                                                                                                |
| `launch-objective`           | Launch one objective as an agent (`requested_source: agent`); never starts its Run Queue; does not attach the calling agent                                                                                     |
| `open-orchestration`         | Open a coordinator and cache its private key. Use the same operation ID to recover an unused key. |
| `close-orchestration`        | Close the specified coordinator by cached orchestration ID or key file. Workers continue. |
| `send-message`               | Store a private message between a coordinator and a linked worker run; retry with the same operation ID and content for the stored receipt. |
| `inbox`                      | Read unacknowledged incoming coordination messages; `--wait-for <seconds>` waits without model calls (exit 0 on mail, 2 on timeout). |
| `ack`                        | Acknowledge 1–50 received coordination messages. Does not answer a question. |
| `thread`                     | Read both directions of one coordination thread by execution request ID. |
| `launch-objectives`          | Launch 1–20 objectives of one mission in the supplied order with per-objective executors and per-item results                                                                                                  |
| `list-execution-targets`     | List the execution targets you can launch a project's objectives on, and the default executor                                                                                                                  |
| `list-deliveries`            | Read one mission's newest-first normalized deliveries as `{ items, total, limit }` (summary, verification, follow-up, delivery-report evidence; never raw payload JSON)                                        |
| `list-items`                 | List live open risks, human actions and suggested objectives of a project or one mission with full detail, without a session; blocking human actions first                                                     |
| `load-context`               | Read mission context without creating a session                                                                                                                                                                |
| `mission-card`               | Read one mission as a compact card: status, progress from objective states, live context, objectives (ADR 0130)                                                                                                |
| `mission-cards`              | Read 1 to 25 missions as compact cards in one request. Use `--view cards --query <text>` for ranked results or `--view cards` with IDs for the same view in request order. |
| `mission-items`              | Read all open items of the attached session's mission with full text and detail; blocking human actions first                                                                                                  |
| `mission-run`                | Preview and coordinate a bounded, ordered mission run.                                                                                                                                                         |
| `mission-status`             | Read mission lifecycle state or wait for a change from a saved cursor.                                                                                                                                         |
| `objective-changes`          | Server read of the objective's synchronized evidence across sessions/devices (`ObjectiveFileChangesDto`); no attach                                                                                            |
| `objective-queue`            | Read the Run Queue in execution order with each objective's agent, model, reasoning effort and revision, the run's settings for dispatched or running entries, and the workspace agent catalog                 |
| `project-items`              | Discover accepted live open items of other missions in the attached session's project, ranked by the objective change ledger plus explicit paths                                                               |
| `project-missions`           | Read one project's review, execute and next missions as compact cards; sections carry totals and page with nextOffset (ADR 0130)                                                                               |
| `prompt`                     | Create mission and attach immediately                                                                                                                                                                          |
| `publish-delivery-summary`   | Publish one reconciled mission headline and summary for that delivery; replays with `replayed: true` on retry                                                                                                  |
| `queue-objective`            | Add or move one objective in the authoritative Run Queue (target-neutral; not a direct launch)                                                                                                                 |
| `read-context`               | Read shared persistent mission context                                                                                                                                                                         |
| `record-work`                | Record completed chat work as a review mission (no session); creates one completed objective, records explicitly declared paths as `agent_declared`, and runs the Gemini delivery summary                      |
| `register-target`            | Register the calling device as an execution target.                                                                                                                                                            |
| `reorder-objectives`         | Replace one mission's complete draft/submitted order                                                                                                                                                           |
| `reorder-project-run-queues` | Reorder the project's Run Queue definitions without touching entry membership. Requires `project:update`                                                                                                       |
| `reorder-run-queue`          | Atomically replace one Run Queue's complete entry order; every live entry exactly once, running and dispatched entries cannot move |
| `report-draft`               | Read the session's provisional report draft, its revision, and what deliver would seal from it (ADR 0078)                                                                                                      |
| `resolve-items`              | Close 1–50 verified open items as `done` or `dismissed` with a reason, as your own decision, without a session; each item needs `mission:update`, refusals are skipped per item                                |
| `restore-items`              | Reopen 1–50 items you closed (the Undo of `resolve-items`); refusals are skipped per item and a superseded item stays closed                                                                                   |
| `resume-follow-up`           | Reopen completed objective for post-delivery work                                                                                                                                                              |
| `retry-queue-entry`          | Retry one held Run Queue entry: clears the hold and resets the attempt budget                                                                                                                                  |
| `run-queue`                  | Read every live Run Queue and entry for one project                                                                                                                                                            |
| `search`                     | Find grouped mission/objective/delivery matches; `--response-version 3` (default) returns `SearchResponseV3`                                                                                                   |
| `statuses`                   | List one project's board columns (names and order are per project; the status type is not)                                                                                                                     |
| `sync-changes`               | Synchronize one bounded objective-ledger batch through Protocol                                                                                                                                                |
| `update`                     | Post progress or activity events; automatically sync the objective ledger                                                                                                                                      |
| `update-artifact`            | Update an existing mission artifact in place (same rules as REST PATCH)                                                                                                                                        |
| `update-mission-due-date`    | Set or change a mission due date with `--due-datetime`, or remove it with `--clear-due-date` (exactly one). Requires `mission:update` |
| `update-objective`           | Rewrite the title or summary, turn auto-advance on or off, edit instructions, request a generated summary, or set or clear a linked resource with `--resource`. Resource edits are for unstarted objectives. Summary changes are draft-only for agents. |
| `update-run-queue`           | Rename one Run Queue, or pause/resume its dispatching. Requires `project:update`                                                                                                                               |
| `write-context`              | Write shared persistent mission context                                                                                                                                                                        |

## Commands that do not require a backend

`help`, `version`, `update`, `init`, `doctor`, `setup`, `agent-setup`, `serve`, `config`, `auth`, `user-token`, `prune`, `contract`, `agent-session`

All other commands require a configured, reachable backend URL and authentication (`protocol auth-status` reports workspace readiness and exits non-zero on authentication or transport failure).

---

## Related docs

- [03 — Agent Protocol](03-agent-protocol.md) — protocol lifecycle and delivery contract
- [04 — Runner and Launch Execution](04-runner-and-launch-execution.md) — runner queue and launch behavior
- [11 — Review, Artifacts, and Change Tracking](11-review-artifacts-and-change-tracking.md) — file-change tracking
