# ADR 0141: Retire the orphaned agent-session shell hook and untrack the server bundle

Date: 2026-12-11
Status: accepted

## Context

`connectors/core/scripts/agent-session-hook.sh` could be rendered into an adapter as
`scripts/agent-session-<action>.sh`, but no adapter manifest declared such a path and no hook
registration referenced one. `components.yaml` still described the rendering as an invariant.

`backend/dist-server/` was tracked although `.gitignore` excluded it. The release workflow had
to hide the rebuilt files from its clean-tree check, and ordinary commits kept adding about
24 MB of generated output to history.

## Decision

Remove the shared hook, its renderer and its invariant. A later adapter that needs a shell
callback for the agent-session channel adds it with its manifest entry and contract text.

Stop tracking `backend/dist-server/`. Both server Dockerfiles and the desktop package build
produce the bundle from source.

## Consequences

Installed connectors do not change behaviour, because the script was never installed. The
`ovld agent-session` commands and the session-channel routes are not affected by this record.
A release made by hand no longer commits the rebuilt bundle.
