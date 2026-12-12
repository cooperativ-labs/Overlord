# ADR 0148: Retire the unlaunched OpenCode harness

Date: 2026-12-11
Status: accepted
Contract version: 184.0.3
Supersedes: none
Amends: ADR 0146
Contract impact: patch

## Context

The OpenCode descriptor and codec were packaged, but the launch catalog and CLI
had no OpenCode launch path. The launch-channel issuer accepts only
`codex-app-server`. The prototype lacked a supported way to obtain a scoped
credential, and the CLI's HTTP sidecar was called only by its own dispatcher
and tests. The component registry nevertheless described a generic port mode.

## Decision

Remove the OpenCode descriptor, codec, and HTTP sidecar implementation. Remove
the port mode from the CLI component registry. Keep the Codex app-server
sidecar and the shared control-plane channel interface.

## Consequences

The packaged connector registry and capability catalog omit OpenCode. Codex
app-server remains the launchable control-plane adapter. This correction changes
no closed vocabulary, REST operation, Protocol command, or persisted schema.

## Alternatives considered

Completing the prototype would require launch orchestration and scoped channel
issuance for a new adapter. The owner chose retirement in the December 11 audit.
