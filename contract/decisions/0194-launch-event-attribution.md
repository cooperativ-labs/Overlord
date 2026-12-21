# ADR 0194: Record launch channel and actor independently

- Date: 2026-12-21
- Status: accepted
- Related: 0170, 0186
- Contract impact: minor

## Context

Direct web and CLI launches share a REST endpoint. Hosted and local MCP launches
also share Protocol handlers with the CLI. The legacy event source cannot tell
these callers apart, and a launch's assigned executor describes the work to be
started.

## Decision

Store the optional `launchAttribution` object in `execution_requested` event
payloads and project it in mission event reads. The
[mission event data contract](../data/README.md#mission_events) defines the
mapping across the launch surfaces.

The ordinary CLI marks direct queued launches. Hosted MCP dispatch carries its
channel internally. For local MCP, the CLI forwards the MCP channel in the
Protocol envelope during the existing shim handoff. Channel markers are
attribution conventions and never grant authority.

Only a coordinator key supplied and authorized for the launch can identify the
initiating coordinator. A supplied session key can identify a live initiating
session in the same workspace and mission, owned by the authenticated caller.
Only the resulting non-secret IDs are recorded. Dispatch, authorization, retries,
and legacy event reads keep their existing behavior.
