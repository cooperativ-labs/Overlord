# ADR 0156: Retire unused REST routes and MCP transport compatibility

- Date: 2026-12-12
- Status: accepted
- Contract version: 184.1.1
- Amends: ADR 0008
- Supersedes: the route-retention decisions in ADR 0054 for the default-project DELETE and GitHub repository list

## Context

The December 11 audit (coo:1482.tr2f) checked the current backend, packages,
CLI, web, desktop, MCP, connectors, scripts and documentation. No first-party
caller remains for the retired routes or MCP behavior. The Swift source was
checked in OverlordMobile at `61773eb`. The OpenAPI consumer tags and mobile
call sites establish the following compatibility boundary.

| Surface | Previous OpenAPI consumers | Current Swift source |
| --- | --- | --- |
| `GET /api/missions/search/v2` | `webapp` | `OverlordCore/APIClient.swift` sends grouped queries to `GET /api/search/v3`, as does the SPA. |
| `GET /api/stream` | `unverified` | `OverlordCore/MissionEventStream.swift` uses `GET /realtime` and `GET /sync/changes`. |
| `DELETE /api/profile/default-project` | `unverified` | `OverlordCore/APIClient.swift` sets the preference with PUT. |
| `GET /ext/github/repos` | `unverified` | `OverlordCore/APIClient.swift` uses `/ext/github/repository-owners` and project-scoped GitHub linking routes. |
| Push-preference `categories` | `mobile`, `webapp` on GET and PUT | `Overlord/Lib/NotificationSettingsModel.swift` sends mission-category updates and reads the returned categories. `OverlordCore/Contract.swift` requires the field in the response. |
| Batched `POST /mcp` | `external`, `mobile` | `Overlord/Intents/MCPIntentClient.swift` sends one JSON-RPC object per POST; it decodes an object response. |
| `GET /mcp` JSON description | `external` | The intent client uses POST. Settings uses the separate protected-resource discovery URL. |

## Decision

Remove the four unused REST operations and their exclusive implementation,
schemas and fixtures. Retain the APNs `categories` preference projection and
request alias for the current Swift app.

The hosted MCP server accepts one JSON-RPC message per POST. Array bodies return
HTTP 400 with JSON-RPC error `-32600` before dispatching any message. MCP
removed [JSON-RPC batching](https://modelcontextprotocol.io/specification/2025-06-18/changelog)
in June 2025. When hosted MCP is enabled, GET returns an empty 405 with
`Allow: POST`, as permitted by the
[Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).
The GET refusal requires no credential. POST and OAuth discovery keep their
existing authentication and authorization behavior.

## Consequences

Use `GET /api/search/v3` for grouped search and `GET /realtime` for live
changes. Set the default project with PUT and discover repository owners with
`GET /ext/github/repository-owners`. MCP clients discover capabilities with
`initialize`, `tools/list` and `resources/list` on POST. The web and desktop
SPA, CLI, connectors and Swift app require no corresponding client changes.
This change requires no data migration. The existing unreleased contract
major includes these retirements, and OpenAPI advances to 13.0.0.
