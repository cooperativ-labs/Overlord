# ADR 0169: Retire the legacy hosted MCP connector

- Date: 2026-12-15
- Status: accepted
- Contract version: 188.0.0
- Amends: 0168

## Context

ADR 0168 introduced the Railway MCP gateway and kept the Vercel connector
during migration. The Railway authentication flow is live and the owner
confirmed both ChatGPT and Claude can connect to it.

## Decision

The hosted web deployment returns HTTP 410 on the former connector, discovery
and machine-facing OAuth paths before the SPA fallback. Browser consent stays
at the web app's /oauth/approve route and uses the existing backend consent API.
The gateway owns the hosted public protocol URLs. With a separate MCP origin
configured, approval and token exchange accept that root resource with one
optional trailing slash. Deployments without a separate origin continue to use
the backend's existing path-based resource and issuer discovery.

## Consequences

Clients using the old web address reconnect to https://mcp.ovld.ai and complete
OAuth again. Rollback restores the compatible web and backend deployments as a
pair. See the [Railway runbook](../../.railway/README.md).

## Alternatives considered

Keeping the proxy would retain two public connector paths. Redirecting it would
leave existing clients with issuer and resource identifiers tied to the old
origin. HTTP 410 makes the retired entry points explicit for all HTTP methods.
