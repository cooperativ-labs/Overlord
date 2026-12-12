# ADR 0159: Share branch planning and CLI mission creation

- Date: 2026-12-12
- Status: accepted
- Supersedes: ADR 0014's requirement for two implementations

## Branch planning

The CLI already bundles `@overlord/core`. Put the planner there so runner
checkout preparation and backend branch prediction use one implementation.
Keep the golden vectors and run them in both component suites. The planner
requires only `node:path` and keeps the existing branch and worktree behavior.

## CLI creation

The top-level `ovld create` and `ovld prompt` pass their existing inputs to
the corresponding Protocol commands. The CLI resolves an omitted project
using its existing first-accessible-project fallback. Explicit instructions
take precedence over positional text, and a batch takes precedence over
single-objective instructions. The Protocol decoder validates JSON, flag
combinations and objective settings. It supplies validation messages and
nonzero exits through the usual CLI error path. Inline batches use the
Protocol size limit. Both top-level commands accept `--objectives-file` for
file or stdin batches.

Both commands print the Protocol JSON response on stdout in all output modes.
`create` returns the mission and created objectives. `prompt` attaches an
immediate session and reports its key on stderr. The earlier REST path created
a mission then queued a launch. `--agent` names the attaching agent on
`prompt`, while the persisted objective agent, model and reasoning effort
follow normal Protocol selection and defaulting. The Protocol path controls
authorship, permissions, title and assignment defaults. `--title` sets the
mission title, and individual objective titles come from batch items or their
instructions.

The CLI reports the server's swap warning on stderr after a successful
request, and keeps its objective association in the JSON create response.
This replaces the client-side check before submission. Protocol support for
structured warnings and existing protocol request and response shapes remain
the same.
