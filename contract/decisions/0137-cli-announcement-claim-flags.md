# ADR 0137: Repeatable CLI claim flags for announcements

Date: 2026-12-11
Status: accepted
Supersedes: none
Contract impact: minor

## Context

ADR 0134 gave `announcement-post` and `announcement-update` claim inputs as JSON
arrays. A typical post claims one version and one or two ADR numbers, and an
agent writing shell commands has to assemble an array for each kind.

## Decision

The CLI accepts `--version-claim <json>` and `--adr-claim <json>`, each
repeatable with one claim object per occurrence. It collects them in order into
the `--version-claims-json` or `--adr-claims-json` flag the Protocol Layer
already takes. Mixing a repeatable flag with the array or file form of the same
kind is an error, so no claim is silently dropped. The CLI checks only that each
value is a JSON object; field rules stay in the Protocol Layer.

## Consequences

- One backend wire shape serves the CLI, MCP and direct callers.
- Version text travels inside a JSON string, so any scheme passes unchanged
  without per-field flags or delimiter rules.
- A CLI older than this change does not combine repeated claim flags, so an
  agent needs the updated CLI to use them.

## Alternatives considered

- **Delimited values such as `path:version`.** Rejected: version text and paths
  may contain any delimiter, and ADR claims have four fields.
- **Accept the flags in the Protocol Layer.** Rejected: the request envelope
  carries one value per flag, and MCP already sends typed arrays.
