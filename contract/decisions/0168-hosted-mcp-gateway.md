# ADR 0168: Serve hosted MCP through a dedicated gateway

- Date: 2026-12-15
- Status: accepted
- Contract version: 187.2.0
- Supersedes: none
- Amended by: 0169

## Context

The hosted web deployment proxies MCP and machine-facing OAuth to the
backend. The connector needs its own public origin while browser consent
continues using the signed-in web app.

## Decision

Deploy a dedicated gateway at `https://mcp.ovld.ai` to forward only MCP,
OAuth discovery and the public OAuth protocol endpoints across Railway private
networking to the existing backend. Its health endpoint is local to the
gateway, allowing it to start before the backend advertises the new public
origin. The backend owns OAuth clients and codes, token issuance and
revocation, tools, sessions and widgets. The configured MCP origin is also
the issuer. Authorization sends the browser to the configured web app for consent.

Keep the Vercel discovery and proxy during migration. OAuth approval and
exchange use the same canonical resource for a given authorization code.
The new root may include one trailing slash. The explicitly configured
web-origin `/mcp` resource keeps its existing spelling. Deployments without
a separate MCP origin keep the current discovery and resource rules.

## Consequences

The public hostname exposes a small protocol surface while sharing existing
backend auth and session state. A backend hostname alias would expose the
broader API and a standalone MCP server would move or duplicate its state.
The new hostname, private service reference and environment settings are
deployment inputs. Operators can keep the legacy web connector available
while verifying the new hostname.
