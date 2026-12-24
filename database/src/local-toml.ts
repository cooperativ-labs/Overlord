import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify, TomlError } from 'smol-toml';

import { writeFileAtomicallyPreservingMode } from './local-file-write.js';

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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The comment after a one-line scalar assignment, with the space before it. */
const TRAILING_COMMENT = /^[^=]*=[ \t]*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'#[{]+)([ \t]*#.*)$/;

/** Add or replace one scalar in a TOML section without touching unrelated user configuration. */
export function setTomlScalar({
  content,
  section,
  key,
  value
}: {
  content: string;
  section?: string;
  key: string;
  value: string;
}): string {
  const assignment = `${key} = ${value}`;
  const keyPattern = new RegExp(`^([ \\t]*)${escapeRegExp(key)}[ \\t]*=.*$`, 'm');
  // A function replacement: `$&` and friends in a value are text, not patterns.
  const replaceAssignment = (text: string): string =>
    text.replace(keyPattern, line => assignment + (TRAILING_COMMENT.exec(line)?.[1] ?? ''));

  if (!section) {
    const firstSection = content.search(/^[ \t]*\[/m);
    const prefix = firstSection === -1 ? content : content.slice(0, firstSection);
    const suffix = firstSection === -1 ? '' : content.slice(firstSection);
    if (keyPattern.test(prefix)) return replaceAssignment(content);
    return `${assignment}\n${prefix ? `\n${prefix.replace(/^\n+/, '')}` : ''}${suffix}`;
  }

  const header = new RegExp(`^[ \\t]*\\[${escapeRegExp(section)}\\][ \\t]*(?:#.*)?$`, 'm');
  const match = header.exec(content);
  if (!match || match.index === undefined) {
    const separator = content.trimEnd() ? '\n\n' : '';
    return `${content.trimEnd()}${separator}[${section}]\n${assignment}\n`;
  }

  const sectionStart = match.index;
  const bodyStart = sectionStart + match[0].length;
  const nextSectionOffset = content.slice(bodyStart).search(/^[ \t]*\[/m);
  const sectionEnd = nextSectionOffset === -1 ? content.length : bodyStart + nextSectionOffset;
  const body = content.slice(bodyStart, sectionEnd);
  if (keyPattern.test(body)) {
    return `${content.slice(0, bodyStart)}${replaceAssignment(body)}${content.slice(sectionEnd)}`;
  }
  // Append after the section's last line, keeping the blank lines that separate it from the next.
  const lastLine = body.replace(/\s+$/, '');
  const trailing = body.slice(lastLine.length) || '\n';
  return `${content.slice(0, bodyStart)}${lastLine}\n${assignment}${trailing}${content.slice(sectionEnd)}`;
}

/** The scalar `overlord.toml` values shared by the CLI and the desktop shell. */
export type OverlordTomlValues = {
  instanceName: string;
  backendMode: 'local' | 'cloud';
  backendUrl: string;
  databasePath?: string;
  databaseUrl?: string;
  webHost: string;
  webPort: number;
  sqlStudioEnabled: boolean;
  sqlStudioHost: string;
  sqlStudioPort: number;
  sqlStudioBinary: string;
  defaultAgent: string;
  defaultModel?: string;
};

/** What an absent key means, and what a new file is written with. */
export const OVERLORD_TOML_DEFAULTS = {
  instanceName: 'Local Overlord',
  backendMode: 'local',
  backendUrl: 'http://127.0.0.1:4310',
  webHost: '127.0.0.1',
  webPort: 4310,
  sqlStudioEnabled: false,
  sqlStudioHost: '127.0.0.1',
  sqlStudioPort: 4311,
  sqlStudioBinary: 'sql-studio',
  defaultAgent: 'claude'
} as const satisfies OverlordTomlValues;

const TOML_KEYS = {
  instanceName: 'instance_name',
  backendMode: 'backend_mode',
  backendUrl: 'backend_url',
  databasePath: 'database_path',
  databaseUrl: 'database_url',
  webHost: 'web_host',
  webPort: 'web_port',
  sqlStudioEnabled: 'sql_studio_enabled',
  sqlStudioHost: 'sql_studio_host',
  sqlStudioPort: 'sql_studio_port',
  sqlStudioBinary: 'sql_studio_binary',
  defaultAgent: 'default_agent',
  defaultModel: 'default_model'
} as const satisfies Record<keyof OverlordTomlValues, string>;

/** An existing `overlord.toml` that is not valid TOML. It is never overwritten. */
export class OverlordTomlParseError extends Error {
  readonly filePath: string;

  constructor(filePath: string, cause: unknown) {
    // Position only: the parser's own message quotes the file, which can hold a database password.
    const position =
      cause instanceof TomlError ? ` (line ${cause.line}, column ${cause.column})` : '';
    super(
      `${filePath} is not valid TOML${position}, so Overlord left it unchanged. ` +
        'Fix the file, or move it away to start from a new one, then try again.'
    );
    this.name = 'OverlordTomlParseError';
    this.filePath = filePath;
  }
}

type TomlDocument = Record<string, unknown>;

/** Integers stay bigints, so a large one parses and `1` and `1.0` stay distinct when re-rendered. */
function parseLossless(raw: string): TomlDocument {
  return parse(raw, { integersAsBigInt: true });
}

/** An existing `overlord.toml`, or null when there is none yet (or it is blank). */
function readOverlordToml(filePath: string): { raw: string; document: TomlDocument } | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return null;
  try {
    return { raw, document: parseLossless(raw) };
  } catch (error) {
    throw new OverlordTomlParseError(filePath, error);
  }
}

/** Throws `OverlordTomlParseError` when `updateOverlordToml` would refuse this file. */
export function assertOverlordTomlUpdatable(filePath: string): void {
  readOverlordToml(filePath);
}

/**
 * Set `changes` in existing TOML text and keep everything else. The edit is textual, so
 * comments and layout survive, and it is checked by parsing the result. A layout the text edit
 * cannot handle (a quoted key, a multi-line value) is re-rendered instead: every key and table
 * is still kept, comments are not.
 */
function mergeTomlScalars(
  { raw, document }: { raw: string; document: TomlDocument },
  changes: Record<string, string | bigint | boolean>
): string {
  const expected: TomlDocument = { ...document, ...changes };
  let edited = raw;
  for (const [key, value] of Object.entries(changes)) {
    if (document[key] === value) continue;
    edited = setTomlScalar({
      content: edited,
      key,
      value: typeof value === 'string' ? tomlString(value) : String(value)
    });
  }
  try {
    if (isDeepStrictEqual({ ...parseLossless(edited) }, expected)) return edited;
  } catch {
    // Fall through to the re-render.
  }
  return stringify(expected, { numbersAsFloat: true });
}

/**
 * The one writer for `overlord.toml`. In an existing file it changes only the keys in `values`;
 * every other known key, unknown key, table and comment stays. A missing or blank file gets the
 * documented template, filled from `values`, then `newFileValues`, then the defaults.
 *
 * Throws `OverlordTomlParseError`, leaving the file untouched, when it is not valid TOML.
 */
export function updateOverlordToml({
  filePath,
  values,
  newFileValues = {}
}: {
  filePath: string;
  values: Partial<OverlordTomlValues>;
  /** Used only when the file is created. */
  newFileValues?: Partial<OverlordTomlValues>;
}): void {
  const existing = readOverlordToml(filePath);
  if (!existing) {
    const contents = renderOverlordToml({ ...OVERLORD_TOML_DEFAULTS, ...newFileValues, ...values });
    writeFileAtomicallyPreservingMode(filePath, contents);
    return;
  }

  const changes: Record<string, string | bigint | boolean> = {};
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) continue;
    changes[TOML_KEYS[name as keyof OverlordTomlValues]] =
      typeof value === 'number' ? BigInt(value) : value;
  }
  const contents = mergeTomlScalars(existing, changes);
  if (contents !== existing.raw) writeFileAtomicallyPreservingMode(filePath, contents);
}

/** The documented `overlord.toml` template a new file starts from. */
export function renderOverlordToml(values: OverlordTomlValues): string {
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
