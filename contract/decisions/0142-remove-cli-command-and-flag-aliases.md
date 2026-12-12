# ADR 0142: Remove CLI command and flag aliases

Date: 2026-12-11
Status: accepted

## Context

`ovld run`, `connect`, `resume` and `restart` all ran the `launch` code path, and
`ovld execution` ran `attach`. `restart` was documented as a native resume that was never
built. `ovld create` and `ovld prompt` also accepted `--prompt` as an undocumented name for the
instructions, and `ovld config set` accepted a `backend_url` target and a `--path` flag. Its
usage text advertised database targets that it did not implement.

No desktop call, connector skill, command file, hook or webapp command uses any of these.
Overlord has no users of older CLIs to keep working.

## Decision

Remove the aliases without replacements or stubs. Each now fails as an unknown command, unknown
flag or usage error. `ovld launch <agent>` is the only local start command and takes the agent
as a positional argument, so it no longer accepts the `--agent` flag that only the aliases read.
Native resume is not implemented by this change.

`ovld protocol connect`, `ovld protocol hook-event --prompt`, `ovld runner service restart`,
`ovld config get backend_url` and the `database_url` setting that the database package reads are
not affected.

## Consequences

A script or shell alias that uses a removed name must use `ovld launch`, `ovld attach`,
`--objective-instructions` or `ovld config set local|cloud`. No stored data, REST operation or
protocol subcommand changes.
