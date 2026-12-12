# MCP Module — Agent Extension Guide

Read [`contract/CONTRACT.md`](../contract/CONTRACT.md) and the
[component-contract skill](../.claude/skills/component-contract/SKILL.md) before
changing this module. MCP is a contract component as of contract version 0.

## What MCP Owns

The MCP module owns:

- `/mcp` MCP endpoint behavior and protocol-version advertisement.
- MCP tool names, input schemas, prompt names, resource URI patterns, and
  JSON-RPC response shaping.
- OAuth protected-resource metadata for the hosted MCP resource.
- Mapping MCP tool calls to existing service/protocol operations.

It does not own auth, RBAC, database schema, protocol lifecycle semantics, REST
DTOs outside `/mcp`, local filesystem operations, runner queue claiming, or
branch actions.

## Adding a Tool

1. Confirm the tool maps to an existing service/protocol function.
2. Add the tool definition and its private Protocol binding to
   `packages/contract/src/mcp-tools.ts`. Both surfaces use the interpreter in
   `packages/contract/src/mcp-protocol.ts`. Run `yarn connectors:mcp-tools` to
   regenerate the standalone shim's public catalog, bindings, and interpreter.
   Render tools and the Run Queue manager use dedicated handlers.
3. Let backend auth resolve the caller first, then rely on the corresponding
   service/protocol RBAC gate.
4. Do not read or write database tables directly.
5. Update [`README.md`](README.md) and `contract/architecture.md` (MCP Server) if the public tool catalog
   or resource URI contract changes.
6. Add focused tests for tool catalog shape and dispatch behavior.

## Hosted MCP Rules

- [`server.ts`](server.ts) handles HTTP. [`dispatch.ts`](dispatch.ts) handles
  JSON-RPC, tool execution, client sessions, and tasks.

- Mission creation with `projectId` creates a normal mission in that project.
  Inbox-capable tools may omit it only to create the caller's account-owned
  inbox item; hosted MCP must never choose a default project implicitly.
- Keep checkout-local operations out of hosted MCP. Local connector MCP shims
  remain the correct place for CLI/worktree behavior.
- Tool names use the `overlord_<verb>_<noun>` prefix.
- Tool responses should be structured JSON serialized as MCP text content unless
  a richer MCP content type is intentionally added and documented.
