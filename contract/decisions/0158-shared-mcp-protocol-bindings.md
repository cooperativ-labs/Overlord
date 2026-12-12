# ADR 0158: Shared MCP Protocol bindings

Date: 2026-12-12
Status: accepted
Contract version: 184.1.3
Amends: ADR 0138

## Context

The announcement tools derive their Protocol calls from a shared definition.
Other tools repeated their flag mapping in the hosted server and the local
shim. The duplication led to different delivery, update, and argument encoding
behavior.

## Decision

The shared tool catalog declares a private Protocol binding for each tool with
a direct Protocol action. Both MCP servers interpret it to produce the same
subcommand, flag values, and file input contents. The standalone shim bundles
the interpreter at generation time and passes the contents through the CLI,
using stdin for one file flag and private temporary files for any others. The
CLI hashes the resolved contents for retry identity and recognizes saved
attempts made with the previous filename-sensitive digest. The public
`tools/list` projection excludes all binding metadata.

Omit an absent update summary, which lets Protocol generate an event summary
for a report-draft batch. Both delivery tools send an authored mission summary
as `--mission-summary-file`. Protocol also accepts it in the documented
payload envelope for existing clients. Boolean switches emit only when true
unless the binding declares an explicit negated flag, such as
`--no-auto-advance`. Protocol retains lifecycle, validation and authorization
responsibility.

Render tools and the Run Queue manager retain dedicated handlers. Connector
attach retains the adapter agent default and sessionless record-work retains
the CLI's new-attempt behavior when the caller provides no operation id.

## Alternatives considered

- Infer all flags from the public input schema. Several tools rename inputs,
  package an envelope, or choose between commands based on an argument.
  Explicit bindings keep those rules independent of the public schema.
- Keep duplicating mappings in the two servers. The existing transport
  differences show how the copies can drift.
