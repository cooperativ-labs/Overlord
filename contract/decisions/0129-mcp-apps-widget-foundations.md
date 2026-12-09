# ADR 0129: MCP Apps widget foundations

Date: 2026-12-09
Status: accepted
Supersedes: none
Contract impact: minor

## Context

Mission coo:1469 brings interactive MCP Apps to ChatGPT and Claude: a Mission Card, a Project
Mission View, Human Action Items and an Objective Queue, drawn on the approved design board and
planned in `planning/feature-plans/mcp-apps-design-board-and-plan.md`. Before this decision the
hosted MCP server served four widgets from one hand-written inline page that rendered a tool
result as key/value text and made no calls. The widget rule in `architecture.md` allowed a widget
to render only its tool's `structuredContent`, which rules out Refresh, Show more, resolving an
item or changing a queued objective from the widget.

The portable standard is the MCP Apps extension (`io.modelcontextprotocol/ui`, stable spec
2026-01-26): `ui://` resources with `text/html;profile=mcp-app`, `_meta.ui.resourceUri` on the
tool, host-proxied `tools/call` from the view, and the `ui/update-model-context`, `ui/message`,
`ui/open-link` and `ui/request-display-mode` requests. A host that supports it declares the
extension in its `initialize` capabilities. The hosted server is stateless per HTTP request, so
it could not tell, at `tools/list`, whether the client can mount a widget.

## Decision

1. **Widget package.** A new workspace, `packages/mcp-ui` (`@overlord/mcp-ui`; Vite, React,
   Tailwind v4), builds one self-contained HTML file per widget with scripts and styles inlined.
   The build fails when an output references an external script, stylesheet, font, image or
   frame. `mcp/widgets.ts` serves the built files from `OVERLORD_MCP_UI_DIST`,
   `packages/mcp-ui/dist`, or `backend/mcp-ui` (staged beside the bundled server by
   `backend/scripts/build-server.mjs`, built in the Cloud image). Without a build it serves the
   previous inline page, so `resources/read` never fails for a missing build. The four existing
   URIs now use the built generic `structured-result` widget.
2. **Host bridge.** Widgets talk to the host only through the `App` class of
   `@modelcontextprotocol/ext-apps`, pinned at exactly 2.1.0. The server does not use the SDK; it
   keeps its own dispatcher. Each host feature (server tool calls, model context, messages,
   links, display modes) is feature-detected from the host's capabilities and context, and a
   widget degrades to read-only text without it. No host-specific bridge (`window.openai`) is used
   for core behavior.
3. **Theme.** Widgets draw with Overlord's tokens, shared with the web app through
   `packages/presentation` (`@overlord/presentation/tokens.css`, extracted from
   `webapp/web/styles.css`, not copied). The host's theme switches the same `.dark` class the web
   app uses and is followed while the widget is open. The root is transparent and the resource
   asks for the host's border (`prefersBorder: true`). In v1 widgets use the host's
   `--font-sans` and `--font-mono`, then the system stack; Overlord's font files are not inlined.
4. **Widget rule.** A widget may call this server's own MCP tools through the host. Such a call is
   an ordinary `tools/call` on `/mcp`: the same authentication, RBAC and host write confirmation
   as a call from the model. A widget still must not embed third-party frames, hold credentials
   or secrets, make network requests of its own, or depend on host-specific bridges. The CSP
   stays empty.
5. **Client UI capability.** `initialize` reads the client's
   `capabilities.extensions["io.modelcontextprotocol/ui"]` and the server returns an
   `Mcp-Session-Id` (Streamable HTTP). A session records only the capability and the client name,
   in process memory, bound to the caller like MCP tasks (ADR 0089), for a day idle and at most
   10,000 sessions. For a session without the extension, or with it but without
   `text/html;profile=mcp-app`, `tools/list` omits `_meta.ui` and `openai/outputTemplate`,
   `resources/list` lists no widget resources, and render tools omit UI metadata from results.
   Text and `structuredContent` never change. A request without a session the server holds (none
   sent, expired, or lost on restart) is answered as before detection, with the metadata, and is
   never refused with 404: the extra keys are harmless to a text-only client, while dropping them
   for an unknown client could hide widgets from a host that does support them.
6. **Tool annotations.** Every catalog tool declares `readOnlyHint`, `destructiveHint` and
   `openWorldHint` as explicit booleans, now enforced by the catalog's type. ChatGPT requires them.
7. **Shared presentation.** Status-type styling (`STATUS_CONFIG`), objective state icons and
   labels, agent key folding and display names, and relative-time formatting move from the web app
   to `packages/presentation`. The web app re-exports them from their old paths; its behavior and
   built CSS are unchanged.

## Consequences

- Render tools added by later objectives attach their widget through `_meta.ui.resourceUri` and
  read `McpRequestContext.ui` to omit UI metadata for text-only clients.
- A client that does not send `Mcp-Session-Id` back keeps today's behavior. A server restart
  forgets sessions; those clients also keep today's behavior until they initialize again.
- The Cloud image and `ovld serve` bundles need `yarn workspace @overlord/mcp-ui build` before
  `build:server`, or they serve the inline fallback. The desktop app does not stage the widgets
  and serves the fallback when hosted MCP is enabled there.
- Each built widget carries React and the ext-apps SDK, about 450 KiB of HTML.
- `@modelcontextprotocol/ext-apps` 2.x requires `@modelcontextprotocol/client` 2, zod 4.2 or later
  and Node 20 or later; these are dependencies of the widget package only.
