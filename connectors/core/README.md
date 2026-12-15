# Connector Core

Connector Core is the shared source for Overlord workflow instructions that every agent connector extends.

## Table of Contents

- [For Users](#for-users)
  - [What Connector Core provides](#what-connector-core-provides)
- [For Developers](#for-developers)
  - [Core vs adapter responsibilities](#core-vs-adapter-responsibilities)
  - [Files](#files)

## For Users

### What Connector Core provides

Connector Core defines the durable protocol behavior every agent connector must
follow:

- attach before execution work
- treat mission context as authoritative
- update or heartbeat while working
- ask exactly one blocking question and stop
- deliver last with a behavior-level summary, declaring only paths native capture missed
- use safe stdin/file flags for shell-special payloads
- repair local auth/setup before asking the user to intervene

You do not install Connector Core directly. It is bundled into each agent adapter
that ships a skill/command bundle (Claude, Codex, Cursor, PI, Antigravity) when you
run `ovld agent-setup <agent>`. See the
[connectors module README](../README.md) for setup instructions.

## For Developers

### Core vs adapter responsibilities

Adapters own harness-specific packaging:

- native plugin manifests
- the native path and format of slash commands (the command text itself is core, see below), or MCP tool aliases
- hook registration and scripts
- launch prompt wrappers
- model, effort, and context-file flag mapping

When building a Connector Plugin, adapter skill templates include `<!-- @connector-core -->`.
`ovld agent-setup <agent>` interpolates connector core content from
`connectors/core/overlord-mission/` into that marker and copies core reference files
into the installable plugin package. Do not fork the core protocol rules into each adapter.

The same rendering path carries the local MCP shim. `scripts/overlord-mcp.mjs` is the
single source for the stdio MCP bridge that Codex, Cursor, and Antigravity install, and for
the `overlord-hooks` server that Claude starts with `--hooks`;
`ovld agent-setup <agent>` substitutes `__OVERLORD_ADAPTER_KEY__` with the adapter key
(`DEFAULT_AGENT` and `serverInfo.name`) and writes the result into the adapter's install
path. There are no adapter-local copies to keep in step.

The committed `overlord-mcp.mjs` is itself a generated bundle. Edit the source modules in
`scripts/overlord-mcp/` (`transport`, `tools`, `dispatch`, `hooks`, `status-line`, wired up
by `index`), then run `yarn connectors:mcp-tools`. `yarn connectors:check` fails when the
bundle is stale. Two constraints hold:

- It must stay a standalone runnable `.mjs`. The rendered file is copied into the
  user's home and started directly by the harness, so it may not import anything
  repo-local or require a build step at install time.
- Its tool list comes from the shared catalog in `packages/contract/src/mcp-tools.ts`,
  which is bundled in. Edit tool schemas there, not in the shim; `backend/mcp.test.ts`
  asserts the shim publishes the catalog verbatim (minus `outputSchema`).

Post-tool mutation capture uses the same ownership model. The single
`scripts/capture-change-hook.sh` template is rendered with the adapter key into the existing
Codex, Cursor, and Antigravity native hook paths. It must remain standalone Bash, scope only from
`OVERLORD_OBJECTIVE_ID`, and pass stdin unchanged to `ovld protocol capture-change`. Adapter
directories contain the native registrations, fixtures, and managed paths, but no callback copy.
Claude ships no hook script: its `PostToolUse` hook is an `mcp_tool` call to the shim in
`--hooks` mode, which runs the same command.

Slash commands follow the same model. Each command is written once in `commands/<name>.md`
with `{{arguments}}` and `{{agent}}` placeholders. `ovld agent-setup` renders it for Claude and
Cursor as `commands/<name>.md` and for Antigravity as `skills/<name>.md`, adding the native
front matter. Codex and PI install no commands. `yarn connectors:commands:check` fails on an
adapter-local copy.

`connectors/VERSION` drives the reported `serverInfo.version`; patch it with
`yarn connectors:version:sync`, never by hand.

### Files

- `overlord-mission/SKILL.md` — shared mission lifecycle workflow.
- `overlord-mission/reference/` — shared protocol, context, device, MCP/API, and shell-escaping references.
- `commands/` — shared slash-command sources, rendered per adapter.
- `scripts/overlord-mcp/` — source modules of the shared local MCP shim.
- `scripts/overlord-mcp.mjs` — the bundled shim (generated), rendered per adapter.
- `scripts/capture-change-hook.sh` — shared post-tool mutation callback, rendered into each
  supporting adapter's native managed path.
- `scripts/hook-event.sh` — shared lifecycle callback for Codex prompt submission and Cursor
  prompt submission and Stop. Setup substitutes the adapter key and canonical event type.
