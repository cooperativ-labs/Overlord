# ADR 0138: Announcement board MCP tools

Date: 2026-12-11
Status: accepted
Contract version: 182.37.0
Supersedes: none

## Context

ADRs 0134-0136 define six announcement Protocol commands and already word their
returned actions as `overlord_announcement_*` tools for MCP sessions. Neither MCP
server published those tools. The local connector shim reaches Protocol through
the CLI, which printed only an error message for a refusal, so an agent on the
shim could not see who held a claimed number or the current revision.

## Decision

The shared MCP catalog publishes `overlord_announcement_list`, `_show`, `_post`,
`_update`, `_flag_claim` and `_reply`, one per Protocol command. Apart from the
optional addressing ids, each input is the command's flag in camelCase, with
typed `versionClaims`, `adrClaims` and `claimUpdates` arrays. Both servers derive
the Protocol flags from that schema and send `--connection-method mcp`. They add
no validation beyond required arguments, so identity, authorization, errors and
results are Protocol's. Every tool requires `sessionKey` and none accepts an
author.

When an `announcement-*` command is refused with `details`, the CLI also prints
`{ error, code, details }` on stdout, which the shim returns with the error. The
shim attaches a flag value that begins with a dash to its flag, so free text such
as a Markdown list is not read as another flag.

## Consequences

- An input added to an announcement command needs only a catalog property whose
  camelCase name matches the flag.
- The local shim needs a CLI and backend that know the announcement commands.
  An older CLI still runs them but omits refusal details.
- Error text differs in framing between the servers (the shim includes the CLI's
  command failure message); the message, `code` and `details` are the same.
- Peer retirement is annotated as an ordinary write: it preserves history and
  Protocol checks its evidence, so unattended agents are not stopped for
  confirmation.

## Alternatives considered

- **A hand-written argument mapping per tool in each server.** Rejected: twelve
  mappings of the same names can drift from each other and from the catalog.
- **Have the shim call the backend directly.** Rejected: the CLI owns
  authentication and backend resolution for the shim.
