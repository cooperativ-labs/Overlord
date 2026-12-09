# ADR 0127: MCP agent catalog and creation reasoning

Status: Accepted

## Context

Agents need the effective workspace model catalog and must be able to select thinking effort when creating the first objective. Hosted and local MCP must share authorization and assignment semantics.

## Decision

Expose a read-only Protocol catalog command and MCP tool using the existing workspace catalog resolver and launch:read authorization. Resolve explicit workspace or project scope and deny project automation credentials. Do not seed settings on read. Forward optional creation reasoning effort through the existing objective assignment service, which enforces agent and manual restrictions and project defaults. Return the resolved persisted assignment.

## Consequences

Both MCP adapters use the same schema and protocol behavior. Existing calls remain valid. Connector distributions must be updated for the local tool. No new database or REST surface is introduced.
