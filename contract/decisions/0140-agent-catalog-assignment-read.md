# ADR 0140: Agent catalog reads for objective assignment

Date: 2026-12-11
Status: accepted
Supersedes: ADR 0127's catalog permission rule

## Context

Hosted MCP uses mission-lifecycle tokens. These credentials have `objective:read`
and can already inspect assignment choices through the queue (ADR 0132). The
standalone catalog tool failed for those credentials because it required
`launch:read`. Agents also need to discover assignment choices from CLI help.

## Decision

Protocol `agent-catalog` accepts either `objective:read` or the existing
`launch:read` in the target workspace. Project scope additionally requires
`project:read`. The operation preserves workspace membership, token consent,
and project automation denial. It reads the effective catalog without seeding settings.

The CLI adds `ovld models catalog` as a JSON entry point to this Protocol
operation. The hosted MCP handler and the local connector already delegate to it.

## Consequences

Existing mission-lifecycle credentials work without new consent or token issuance.
The catalog response includes model identifiers, labels, enabled status, reasoning
options, defaults, and any harness version and report timestamp. REST catalog and
launch settings retain their existing permission checks. Extending the token
preset with `launch:read` would also grant access to other launch surfaces.
