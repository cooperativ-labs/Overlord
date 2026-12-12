import { parse } from 'smol-toml';

/** A TOML basic string. JSON string escaping is a valid subset of TOML basic strings. */
export function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** Parse TOML text, returning `{}` for malformed input instead of throwing. */
export function parseTomlSafe<T extends object = Record<string, unknown>>(raw: string): T {
  try {
    return parse(raw) as T;
  } catch {
    return {} as T;
  }
}

/** The scalar `overlord.toml` values shared by the CLI and the desktop shell. */
export type OverlordTomlValues = {
  instanceName: string;
  backendMode: 'local' | 'cloud';
  backendUrl: string;
  webHost: string;
  webPort: number;
  sqlStudioEnabled: boolean;
  sqlStudioHost: string;
  sqlStudioPort: number;
  sqlStudioBinary: string;
  defaultAgent: string;
  /** Rendered only by the `documented` style. */
  databasePath?: string | null;
  databaseUrl?: string | null;
  defaultModel?: string | null;
};

/**
 * The one renderer for `overlord.toml`.
 * - `compact` is what the desktop shell writes (keys only).
 * - `documented` is what `ovld` writes (adds explanatory comments and the optional
 *   `database_path`, `database_url` and `default_model` keys).
 */
export function renderOverlordToml(
  values: OverlordTomlValues,
  { style = 'compact' }: { style?: 'compact' | 'documented' } = {}
): string {
  if (style === 'compact') {
    return `# Overlord instance configuration
instance_name = ${tomlString(values.instanceName)}
backend_mode = ${tomlString(values.backendMode)}
backend_url = ${tomlString(values.backendUrl)}
web_host = ${tomlString(values.webHost)}
web_port = ${values.webPort}
sql_studio_enabled = ${values.sqlStudioEnabled ? 'true' : 'false'}
sql_studio_host = ${tomlString(values.sqlStudioHost)}
sql_studio_port = ${values.sqlStudioPort}
sql_studio_binary = ${tomlString(values.sqlStudioBinary)}
default_agent = ${tomlString(values.defaultAgent)}
`;
  }

  return `# Overlord local instance configuration
instance_name = ${tomlString(values.instanceName)}
backend_mode = ${tomlString(values.backendMode)}
backend_url = ${tomlString(values.backendUrl)}

# Published CLI backend target.
# Local mode expects a Desktop/local backend listening on the loopback URL.
# Cloud mode points at a hosted Overlord backend.
#
# backend_mode = "local"
# backend_url = "http://127.0.0.1:4310"
# backend_mode = "cloud"
# backend_url = "https://overlord.example.com"

${values.databasePath ? `database_path = ${tomlString(values.databasePath)}` : '# database_path = ""'}
# Legacy local-backend database location. The published npm CLI does not open
# SQLite; these keys are consumed only by local backend packages such as Desktop.
# database_path = "./database/.local/Overlord.sqlite"
#
# Legacy backend database URL for backend packages that talk directly to Postgres.
${values.databaseUrl ? `database_url = ${tomlString(values.databaseUrl)}` : '# database_url = "postgres://user:password@host:5432/overlord"'}
web_host = ${tomlString(values.webHost)}
web_port = ${values.webPort}
sql_studio_enabled = ${values.sqlStudioEnabled}
sql_studio_host = ${tomlString(values.sqlStudioHost)}
sql_studio_port = ${values.sqlStudioPort}
sql_studio_binary = ${tomlString(values.sqlStudioBinary)}
default_agent = ${tomlString(values.defaultAgent)}
${values.defaultModel ? `default_model = ${tomlString(values.defaultModel)}` : '# default_model = ""'}
# Terminal launch settings live on user_execution_target_preferences.terminal_profile_json
# for this user's local target fingerprint. Configure them with ovld setup.

# Optional workspace agent catalog (merged over bundled defaults on first seed / refresh).
# [agent_catalog.claude]
# label = "Claude Code"
# available_by_default = true
# reasoning_label = "Thinking"
#
# [[agent_catalog.claude.models]]
# id = "claude-sonnet-4-6"
# display_name = "Sonnet 4.6"
# reasoning_options = ["low", "medium", "high"]
`;
}
