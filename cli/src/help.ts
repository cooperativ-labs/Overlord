export function printHelp({ primaryCommand }: { primaryCommand: string }): void {
  console.log(`Overlord CLI
    
INSTRUCTIONS FOR AI AGENTS: run \`${primaryCommand} protocol help\` for the full mission lifecycle reference.

Primary command: ${primaryCommand}

General:
  ${primaryCommand} auth login [--token <out_...>]   Configure backend and log in
  ${primaryCommand} auth status [--json]           Show backend URL and login status
  ${primaryCommand} user-token create --label <l> [--expires-in 90d] [--no-expiry] [--scope full|mission-lifecycle|project-automation]
                                                 [--project <id|name>]  (required for project-automation)
                                                 Mint a USER_TOKEN (prints the secret once)
  ${primaryCommand} user-token list [--json]       List your tokens (never shows secrets)
  ${primaryCommand} user-token revoke <id>         Revoke a token immediately
  ${primaryCommand} user-token rename <id> <label> Rename a token without rotating it
  ${primaryCommand} help                         Show this help message
  ${primaryCommand} version [--json]             Show the installed CLI version
  ${primaryCommand} update [--check] [--force] [--json]
                                                 Check for or install the latest published CLI
  ${primaryCommand} init [--json]                Create overlord.toml with a local backend URL
  ${primaryCommand} serve [--host <h>] [--port <p>] [--db <path>] [--json]
                                                 Boot the web/REST server (creates + migrates the DB on first run)
  ${primaryCommand} doctor [--json]              Validate backend and connector installs
  ${primaryCommand} contract check <manifest-path> [--json]
                                                 Validate a conformance-manifest.yaml against the contract schema
  ${primaryCommand} prune [--force] [--json]     Reclaim disposable scratch after delivery and keep exported temp roots
                                             --force removes protected paths too and can disrupt open sessions
  ${primaryCommand} config list [--json]         Show local configuration
  ${primaryCommand} config set                   Choose local/cloud backend interactively
  ${primaryCommand} config set local [url]       Use a local backend URL (default: http://127.0.0.1:4310)
  ${primaryCommand} config set cloud <url>       Use a hosted backend URL
  ${primaryCommand} setup [--json]               Configure backend, agents, and terminal interactively

Connectors:
  ${primaryCommand} agent-setup [--json]         List installable agent connectors
  ${primaryCommand} agent-setup <agent> [--dry-run] [--export <dir>]
                                                 Install/repair one connector; Codex --export
                                                 writes a package without installing it
  ${primaryCommand} agent-setup all [--dry-run]  Install/repair all supported connectors
  ${primaryCommand} agent-setup claude|codex --status-line
                                                 Also show the bound mission and objective in
                                                 the agent's status line (never replaces yours;
                                                 Codex 0.171+ with its custom status line flag)
  ${primaryCommand} status-line --agent <key> [--payload-file -] [--native-session-id <id>]
                     [--json|--ui-tree]          Status line for a harness session: mission,
                                                 objective, awaiting/blocked; silent when unbound
  ${primaryCommand} models [codex] [--provider <id>] [--sync] [--workspace-id <id>] [--json]
                                                 Codex models and efforts this machine supports
                                                 (live from codex app-server); --sync offers them
                                                 in the workspace model picker
  ${primaryCommand} models catalog [--project-id <id|slug|name>] [--workspace-id <id|slug|name>]
                                                 Effective agent and model catalog as JSON
  ${primaryCommand} agent-session capabilities [<agent>] [--json]
                                                 What a harness can really do on the agent-session
                                                 surfaces — fixture-backed, offline, authoritative
  ${primaryCommand} agent-session attach [--objective-id <ref>] [--channel-id <id>]
                                                 Open the Codex TUI on a running app-server session
                                                 on this machine (Codex app-server mode)

Organizations:
  ${primaryCommand} org-setup --org-name "<name>" [--workspace-name <name>] [--workspace-slug <slug>]
                              [--logo <path>] [--no-input] [--if-needed] [--json]
                                                 One-time org + first-workspace onboarding for a
                                                 profile with zero workspace memberships. Prompts
                                                 interactively on a TTY; --if-needed is a no-op (exit 0)
                                                 once you already belong to an organization.

Projects:
  ${primaryCommand} create-project --name "<name>" [--directory <path>|--no-directory]
  ${primaryCommand} add-cwd [--directory <path>] [--project-id <id>] [--key <resourceKey>] [--primary true|false] [--access read|read_write] [--workspace-resource-id <id>]
                                                 (prompts to pick a project when --project-id is omitted)
  ${primaryCommand} add-url --url <git-url> --project-id <id> [--key <resourceKey>] [--primary true|false] [--access read|read_write] [--workspace-resource-id <id>]
                                                 --workspace-resource-id links the resource to the shared
                                                 workspace identity another project's resource reports
                                                 (\`workspaceResourceId\`); omitted, it gets its own.

Execution targets:
  ${primaryCommand} add-et --name "<name>" [--workspace-id <id-or-name>] [--json]
                                                 (announce this machine as an execution target)

Missions:
  ${primaryCommand} create "<instructions>" [--objective-agent <id> --objective-model <id> --objective-reasoning-effort <level>] [--objectives-json '[{"instructions":"..."}]' | --objectives-file <path|->] [--auto-advance|--no-auto-advance] [--json]
  ${primaryCommand} inbox create --title "<title>" --objective "<objective>" [--json]
  ${primaryCommand} prompt "<instructions>" [--json]  Create and attach a session
  ${primaryCommand} attach <missionId> [agent] [--json]
  ${primaryCommand} missions list [--status <csv>] [--project-id <id>] [--json]
                                               --status filters status TYPES
                                               (draft,execute,review,complete,blocked,cancelled),
                                               not the project-defined status names on a board
  ${primaryCommand} statuses list --project-id <id|slug|name> [--json]
                                               List one project's board columns (key, name, type,
                                               position, default/terminal). Statuses are defined
                                               per project, so they vary between projects.
  ${primaryCommand} mission context|events|deliveries|artifacts|file-changes <missionId> [--json]
  ${primaryCommand} requests [--mission-id <id>] [--objective-id <id>] [--json]
                                               List open and recent agent decisions
  ${primaryCommand} requests resolve <id> --revision <n> --decision allow|deny|ask [--text <text>]
                                               Answer a question or choice, or allow or deny
                                               a Codex app-server approval you launched

Launch and runner:
  ${primaryCommand} launch <agent> --mission-id <missionId> [--branch <name>] [--no-worktree] [--dry-run] [--json]
  ${primaryCommand} runner once|start|status|clear|clear-all [--branch <name>] [--no-worktree] [--json]

Changes:
  ${primaryCommand} changes status --mission-id <id> [--objective-id <id>] [--json]

Agents:
  Built-in agents (claude, codex, cursor, pi, antigravity) need an
  installed connector (${primaryCommand} agent-setup <agent>). Launch with:
  ${primaryCommand} launch <agent> --mission-id <missionId>
  Use ${primaryCommand} protocol help for the full mission lifecycle reference.
  Key protocol commands: auth-status, discover-project, create, prompt, attach,
  connect, load-context, list-deliveries, launch-objective, launch-objectives,
  open-orchestration, close-orchestration, send-message, inbox, ack, thread,
  list-execution-targets, reorder-objectives,
  update, heartbeat, ask, deliver.

Protocol (JSON output by default):
  ${primaryCommand} protocol attach --mission-id <id> | --objective-id <display-id>
  ${primaryCommand} protocol update --objective-id <display-id> --session-key <key> --summary "..."
  ${primaryCommand} protocol heartbeat --mission-id <id> --session-key <key>
  ${primaryCommand} protocol ask --mission-id <id> --session-key <key> --question "..."
  ${primaryCommand} protocol deliver --mission-id <id> --session-key <key> --summary "..."
  ${primaryCommand} protocol search --query "<text>" --status execute,review
  ${primaryCommand} protocol agent-catalog [--workspace-id <id|slug|name> | --project-id <id|slug|name>]
  ${primaryCommand} protocol statuses --project-id <id|slug|name>
  ${primaryCommand} protocol project-missions --project-id <id|slug|name> [--section review|execute|next --offset <n>]
  ${primaryCommand} protocol mission-card --mission-id <id>
  ${primaryCommand} protocol mission-cards --mission-ids-json <json>|--mission-ids-file <path|->
  ${primaryCommand} protocol mission-cards --view cards --query <text> [--project-id <ref>] [--status <csv>] [--limit <n>]
  ${primaryCommand} protocol action-items [--project-id <id|slug|name> | --mission-id <id>] [--filter all|blocking|questions]
  ${primaryCommand} protocol objective-queue [--project-id <id|slug|name>]
  ${primaryCommand} protocol load-context --mission-id <id>
  ${primaryCommand} protocol list-deliveries --mission-id <id>
  ${primaryCommand} protocol launch-objective --objective-id <id> [--agent <agent>]
  ${primaryCommand} protocol reorder-objectives --mission-id <id> --ordered-objective-ids-json '["<id>"]'
  ${primaryCommand} protocol help

After installation, run \`${primaryCommand} auth login\` to choose your backend.

See cli/docs/ for the full command reference.
`);
}
