# ADR 0149: Validate Protocol flags and retire Protocol search v2

- Date: 2026-12-11
- Status: accepted
- Contract version: 184.0.3
- Supersedes: none
- Amends: [ADR 0054](0054-retire-legacy-aliases.md), [ADR 0083](0083-objective-instructions-and-summary.md)

## Context

The December 11 audit (coo:1482.g9q1) found no live Protocol v2 search caller.
Hosted MCP and the connector shim use the default v3 search. Repository-wide
route searches and the Swift API client confirm the mission session-channel mint,
human agent-request release, and human session-input cancel have no current
callers or OpenAPI operations. ADRs 0054, 0146, and 0147 already retired them.
The prior production OpenAPI marked the mint as `[unverified]`. The current
OpenAPI lists `[cli, mobile, webapp]` for `GET /api/agent-requests`. Swift
`APIClient.listAgentRequests` and the CLI request list use its unpaged response.

## Decision

- Ranked Protocol search returns v3. An explicit response version must be 3.
  Exact-reference search keeps its own response. The separately versioned REST
  search remains available.
- Generate the accepted flag names for each Protocol command from
  `protocol-commands.yaml`. Dispatch rejects unknown keys in `flags` and
  `fileInputs` with HTTP 400 `invalid_input`, naming the supplied keys. Existing
  command-level value and combination rules continue to apply.
- Remove the retired flag tables. Objective item keys still follow their
  existing validation. Free-form event and delivery payload metadata has no
  file-evidence authority. File evidence comes from the ledger and declared paths.

## Consequences

CLI, hosted MCP, and connector Protocol requests use the same backend check.
Scripts requesting the v2 envelope must read the v3 response. Scripts passing
retired or misspelled flags receive a named error and must use the documented
command flags. No mobile REST or data migration changes are required.

## Alternatives considered

Maintaining a refusal table catches only previously identified retired names.
A generated allowlist catches typos and makes the contract's flag declarations
the source for every command.
