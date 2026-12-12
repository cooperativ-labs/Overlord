# ADR 0150: Store shared project attach instructions

Date: 2026-12-11
Status: accepted
Contract version: 184.1.0
Supersedes: none

## Context

Projects need shared guidance that reaches agents when they attach to an objective.
Agents can attach after a runner launch, from a terminal, or through hosted MCP.

## Decision

Store the optional prose with the other shared behavior settings in
`projects.settings_json`. The project REST update operation uses the existing
`project:update` permission. A read with `project:read` can display the value in
Project Settings → General. Setting changes use the project change feed.

The shared Protocol service loads the setting from the authorized mission's project
and appends it to the attach response, including on reattach and follow-up resume.
The existing instructions for the chosen connection method and any personal
instructions precede the project section. Project prose stays within the required
Protocol workflow and grants no capabilities. The attach command line carries the
objective reference and the response carries the prose.

## Consequences

Both storage editions use the existing settings column. Older projects have no
project instructions until someone saves them. An edit takes effect the next time
an agent attaches or resumes. The project still uses the same REST routes and
the same Protocol response shape.

## Alternatives considered

- Putting the prose in launch prompts would require each launcher to carry it and
  would miss manual and hosted MCP attaches.
- Copying it to objectives on creation would retain stale guidance after settings
  edits and would require backfilling existing objectives.
