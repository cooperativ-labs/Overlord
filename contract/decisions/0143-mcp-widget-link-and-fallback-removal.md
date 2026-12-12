# ADR 0143: One widget link and no inline widget fallback

Date: 2026-12-11
Status: accepted
Amends: ADR 0129 (decisions 1 and 5)
Contract impact: major

## Context

Hosted tools linked their widget twice: through the MCP Apps key `_meta.ui.resourceUri` and
through `openai/outputTemplate`. OpenAI's Apps SDK reference says to prefer the standard key,
which ChatGPT reads, and calls the other an optional compatibility alias.

When a widget had not been built, `resources/read` served a hand-written inline page that
rendered the tool result as key/value text. The page also read `window.openai.toolOutput`. It
made a broken deployment look like a working one, which hid a missing-widget bug.

The local stdio shim also accepted `Content-Length` framing. The MCP stdio transport is
newline-delimited JSON, and every installed harness uses it.

Overlord has no users of older clients to keep working.

## Decision

1. A tool links its widget only through `_meta.ui.resourceUri`. `openai/outputTemplate` is
   removed from tool definitions, with no replacement.
2. The inline page is removed. When the built file is missing, `resources/read` answers a
   JSON-RPC error that says the widgets are not built. The server bundle build fails without
   the widget build unless `NODE_ENV=development`.
3. The local stdio shim reads and writes only newline-delimited JSON, and declares MCP protocol
   version `2025-11-25`, the same as the hosted server.

## Consequences

- A host that read only `openai/outputTemplate` shows the tool's text and no widget.
- `resources/list` still lists every widget on a server without a build; reading one fails.
- A source checkout that wants widgets runs `yarn mcp-ui:build`.
- A stdio client that sends `Content-Length` headers gets no answer.
- Tool names, input and output schemas, annotations, permissions, REST operations and stored
  data are unchanged.
