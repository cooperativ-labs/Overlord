# Execution Targets And Checkout Paths

Execution targets are canonical rows keyed by a real device fingerprint when known, or by a placeholder until the target registers. Organization labels, user access, project membership, and project checkout paths live in separate association rows. Agents do not manage these rows through `ovld protocol`.

```bash
ovld create-project --name "My Project"
ovld add-cwd --project-id <project_id_or_name>
ovld runner status
```

`ovld runner start` uses the configured backend's `/api/runner/*` management endpoints and the local execution target identity to claim queued execution requests from manual Run and auto-advance. Primary resource directories are scoped per `(project, execution target)`. `ovld runner once` claims at most one request and exits.

## Assigning work to a person

Assign an objective to a person with the agent `manual` (alias `human`): `--objective-agent manual`
on `create`, `prompt`, `add-objectives` and `update-objective`, or `agent: "manual"` over MCP. It
takes no model and is never launched.

- **An agent** — any task an AI agent can complete in a computer environment: coding, internet research, document editing, data analysis, automated testing, etc.
- **`manual`** — any task requiring human presence or judgment: setting credentials or tokens in a third-party UI (e.g. Vercel, AWS), sending physical mail, making a product or business decision, physical-world actions.
