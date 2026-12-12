import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRepoPath } from './config.js';
import { CliError } from './errors.js';

/** Marker in adapter skill templates where connector core body is interpolated. */
export const CONNECTOR_CORE_MARKER = '<!-- @connector-core -->';

export const CONNECTOR_CORE_SKILL_RELATIVE_PATH = 'skills/overlord-mission/SKILL.md';
export const CONNECTOR_CORE_REFERENCE_PREFIX = 'skills/overlord-mission/reference/';

/**
 * The local MCP shim is a single core script rendered per adapter. The only
 * adapter-specific values are the default agent identifier and the reported
 * `serverInfo.name`, both spelled with this placeholder in the core file.
 */
export const CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH = 'scripts/overlord-mcp.mjs';
export const CONNECTOR_ADAPTER_KEY_PLACEHOLDER = '__OVERLORD_ADAPTER_KEY__';

/**
 * One post-tool capture callback is rendered into the harness-native paths of the adapters that
 * still register shell hooks. The path remains adapter-owned; the executable implementation does
 * not. Claude is absent: its PostToolUse hook is an `mcp_tool` call to the rendered MCP shim in
 * `--hooks` mode, which spawns the same `ovld protocol capture-change`.
 */
export const CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_SOURCE = 'capture-change-hook.sh';
export const CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_PATHS: Readonly<Record<string, string>> =
  Object.freeze({
    antigravity: 'hooks/overlord-post-tool-use.sh',
    codex: 'scripts/post-tool-use-hook.sh',
    cursor: 'hooks/overlord-post-tool-use.sh'
  });

const HOOK_EVENT_SOURCE = 'hook-event.sh';
type CommandOverlay = {
  directory: string;
  argumentsFor: (command: string) => string;
  agent: string;
  frontmatter: 'claude' | 'description' | 'none';
};

const COMMAND_OVERLAYS: ReadonlyMap<string, CommandOverlay> = new Map<string, CommandOverlay>([
  [
    'claude',
    {
      directory: 'commands',
      argumentsFor: () => '`$ARGUMENTS`',
      agent: 'claude-code',
      frontmatter: 'claude'
    }
  ],
  [
    'cursor',
    {
      directory: 'commands',
      argumentsFor: command => `the text after \`/${command}\``,
      agent: 'cursor',
      frontmatter: 'none'
    }
  ],
  [
    'antigravity',
    {
      directory: 'skills',
      argumentsFor: () => 'the command argument',
      agent: 'antigravity',
      frontmatter: 'description'
    }
  ]
]);

const CLAUDE_COMMAND_HINTS: ReadonlyMap<string, string> = new Map([
  ['add-objectives', '<mission_id> <ordered objective steps>'],
  ['attach', '<mission_id or objective_id>'],
  ['connect', '<mission_id or objective_id>'],
  ['create', '<objective or raw flags>'],
  ['discuss-objective', '<mission_id or objective_id>'],
  ['load', '<mission_id or objective_id>'],
  ['prompt', '<objective or raw flags>'],
  ['record-work', '[optional additional context]']
]);

const HOOK_EVENT_TYPES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  codex: { 'scripts/user-prompt-submit-hook.sh': 'UserPromptSubmit' },
  cursor: {
    'hooks/overlord-user-prompt-submit.sh': 'UserPromptSubmit',
    'hooks/overlord-stop.sh': 'Stop'
  }
};

/**
 * Locate `connectors/core/overlord-mission`. The CLI package ships a copy under
 * `dist/connectors`, but source checkouts and development overrides are also
 * supported.
 */
export function connectorCoreRoot(): string {
  const override = process.env.OVERLORD_CONNECTORS_DIR;
  if (override) {
    const candidate = path.join(path.dirname(override), 'core', 'overlord-mission');
    if (existsSync(candidate)) return candidate;
  }

  const packaged = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'connectors',
    'core',
    'overlord-mission'
  );
  if (existsSync(packaged)) return packaged;

  let dir = process.cwd();
  while (true) {
    const candidate = path.join(dir, 'connectors', 'core', 'overlord-mission');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return resolveRepoPath('connectors/core/overlord-mission');
}

/**
 * `connectors/core/scripts` — sibling of the core skill directory returned by
 * {@link connectorCoreRoot}, resolved through it so both follow the same
 * packaged/source/override lookup.
 */
export function connectorCoreScriptsRoot(coreRoot = connectorCoreRoot()): string {
  return path.join(path.dirname(coreRoot), 'scripts');
}

export function connectorCoreCommandsRoot(coreRoot = connectorCoreRoot()): string {
  return path.join(path.dirname(coreRoot), 'commands');
}

export function connectorCommandDirectory(adapterKey: string): string | undefined {
  return COMMAND_OVERLAYS.get(adapterKey)?.directory;
}

function commandName(adapterKey: string, relativePath: string): string | undefined {
  const directory = connectorCommandDirectory(adapterKey);
  if (!directory || path.posix.dirname(relativePath) !== directory) return undefined;
  return /^([a-z][a-z0-9-]*)\.md$/.exec(path.posix.basename(relativePath))?.[1];
}

function renderConnectorCommand(adapterKey: string, command: string, coreRoot: string): string {
  const overlay = COMMAND_OVERLAYS.get(adapterKey);
  if (!overlay) {
    throw new CliError({ message: `No command overlay for connector: ${adapterKey}` });
  }
  const sourcePath = path.join(connectorCoreCommandsRoot(coreRoot), `${command}.md`);
  const source = readFileSync(sourcePath, 'utf8');
  const description = /^---\ndescription: (.+)\n---\n/.exec(source)?.[1];
  const body = stripMarkdownFrontmatter(source).trim();
  if (!description || !body.includes('{{arguments}}')) {
    throw new CliError({
      message: `Connector command ${sourcePath} needs a description and {{arguments}}.`
    });
  }
  const rendered = body
    .replaceAll('{{arguments}}', () => overlay.argumentsFor(command))
    .replaceAll('{{agent}}', overlay.agent);
  if (/\{\{[a-z][a-z-]*\}\}/.test(rendered)) {
    throw new CliError({ message: `Unknown placeholder in connector command ${sourcePath}.` });
  }
  if (overlay.frontmatter === 'none') return `${rendered}\n`;

  const metadata = [`description: ${JSON.stringify(description)}`];
  if (overlay.frontmatter === 'claude') {
    const hint = CLAUDE_COMMAND_HINTS.get(command);
    if (!hint) throw new CliError({ message: `Missing Claude argument hint for ${command}.` });
    metadata.push(`argument-hint: ${JSON.stringify(hint)}`, 'disable-model-invocation: true');
  }
  return `---\n${metadata.join('\n')}\n---\n\n${rendered}\n`;
}

export function isConnectorCoreCaptureChangeHookPath({
  adapterKey,
  relativePath
}: {
  adapterKey: string;
  relativePath: string;
}): boolean {
  return CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_PATHS[adapterKey] === relativePath;
}

export function isConnectorCoreMcpShimPath(relativePath: string): boolean {
  return relativePath === CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH;
}

export function isConnectorCoreSkillPath(relativePath: string): boolean {
  return relativePath === CONNECTOR_CORE_SKILL_RELATIVE_PATH;
}

export function isConnectorCoreReferencePath(relativePath: string): boolean {
  return (
    relativePath.startsWith(CONNECTOR_CORE_REFERENCE_PREFIX) &&
    relativePath.endsWith('.md') &&
    !relativePath.includes('..')
  );
}

export function stripMarkdownFrontmatter(text: string): string {
  if (!text.startsWith('---\n')) return text;
  const end = text.indexOf('\n---\n', 4);
  if (end < 0) return text;
  return text.slice(end + 5);
}

export function readConnectorCoreSkillBody(coreRoot = connectorCoreRoot()): string {
  const coreSkillPath = path.join(coreRoot, 'SKILL.md');
  if (!existsSync(coreSkillPath)) {
    throw new CliError({
      message: `Connector core skill missing at ${coreSkillPath}.`
    });
  }
  return stripMarkdownFrontmatter(readFileSync(coreSkillPath, 'utf8')).trim();
}

function renderConnectorCoreScript({
  sourceName,
  label,
  substitutions,
  coreRoot = connectorCoreRoot()
}: {
  sourceName: string;
  label: string;
  substitutions: ReadonlyArray<readonly [placeholder: string, value: string]>;
  coreRoot?: string;
}): string {
  const scriptPath = path.join(connectorCoreScriptsRoot(coreRoot), sourceName);
  if (!existsSync(scriptPath)) {
    throw new CliError({ message: `Connector core ${label} missing at ${scriptPath}.` });
  }

  let rendered = readFileSync(scriptPath, 'utf8');
  for (const [placeholder, value] of substitutions) {
    if (!rendered.includes(placeholder)) {
      throw new CliError({
        message:
          `Connector core ${label} at ${scriptPath} is missing ${placeholder}. ` +
          'Every adapter-specific value must stay an explicit substitution point.'
      });
    }
    rendered = rendered.replaceAll(placeholder, value);
  }
  return rendered;
}

function assertAdapterKey(adapterKey: string): void {
  if (!/^[a-z][a-z0-9_-]*$/.test(adapterKey)) {
    throw new CliError({ message: `Invalid connector adapter key: ${adapterKey}` });
  }
}

export function renderConnectorSkill({
  adapterTemplate,
  coreRoot = connectorCoreRoot()
}: {
  adapterTemplate: string;
  coreRoot?: string;
}): string {
  if (!adapterTemplate.includes(CONNECTOR_CORE_MARKER)) {
    throw new CliError({
      message:
        `Adapter skill template is missing ${CONNECTOR_CORE_MARKER}. ` +
        `Add the marker where connector core content should be interpolated.`
    });
  }

  const coreBody = readConnectorCoreSkillBody(coreRoot);
  const rendered = adapterTemplate.replace(CONNECTOR_CORE_MARKER, coreBody).trimEnd();
  return `${rendered}\n`;
}

export function readConnectorCoreReference({
  relativePath,
  coreRoot = connectorCoreRoot()
}: {
  relativePath: string;
  coreRoot?: string;
}): Buffer {
  if (!isConnectorCoreReferencePath(relativePath)) {
    throw new CliError({
      message: `Not a connector core reference path: ${relativePath}`
    });
  }

  const referencePath = path.join(coreRoot, 'reference', path.basename(relativePath));
  if (!existsSync(referencePath)) {
    throw new CliError({
      message: `Connector core reference missing at ${referencePath}.`
    });
  }
  return readFileSync(referencePath);
}

/**
 * Render the shared local MCP shim for one adapter. The result must stay a
 * standalone runnable `.mjs`: it is copied into the user's home and started
 * directly by the harness, so it may not import anything repo-local.
 */
export function renderConnectorMcpShim({
  adapterKey,
  coreRoot = connectorCoreRoot()
}: {
  adapterKey: string;
  coreRoot?: string;
}): string {
  assertAdapterKey(adapterKey);
  return renderConnectorCoreScript({
    sourceName: path.basename(CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH),
    label: 'MCP shim',
    substitutions: [[CONNECTOR_ADAPTER_KEY_PLACEHOLDER, adapterKey]],
    coreRoot
  });
}

/** Render the shared post-tool capture callback into its harness-native path. */
export function renderConnectorCaptureChangeHook({
  adapterKey,
  coreRoot = connectorCoreRoot()
}: {
  adapterKey: string;
  coreRoot?: string;
}): string {
  assertAdapterKey(adapterKey);
  return renderConnectorCoreScript({
    sourceName: CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_SOURCE,
    label: 'capture-change hook',
    substitutions: [[CONNECTOR_ADAPTER_KEY_PLACEHOLDER, adapterKey]],
    coreRoot
  });
}

export function managedFileSourceExists({
  sourceDir,
  relativePath,
  adapterKey,
  coreRoot = connectorCoreRoot()
}: {
  sourceDir: string;
  relativePath: string;
  adapterKey: string;
  coreRoot?: string;
}): boolean {
  if (isConnectorCoreReferencePath(relativePath)) {
    return existsSync(path.join(coreRoot, 'reference', path.basename(relativePath)));
  }
  if (isConnectorCoreMcpShimPath(relativePath)) {
    return existsSync(
      path.join(
        connectorCoreScriptsRoot(coreRoot),
        path.basename(CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH)
      )
    );
  }
  if (isConnectorCoreCaptureChangeHookPath({ adapterKey, relativePath })) {
    return existsSync(
      path.join(connectorCoreScriptsRoot(coreRoot), CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_SOURCE)
    );
  }
  if (HOOK_EVENT_TYPES[adapterKey]?.[relativePath]) {
    return existsSync(path.join(connectorCoreScriptsRoot(coreRoot), HOOK_EVENT_SOURCE));
  }
  const command = commandName(adapterKey, relativePath);
  if (command) {
    return existsSync(path.join(connectorCoreCommandsRoot(coreRoot), `${command}.md`));
  }
  return existsSync(path.join(sourceDir, relativePath));
}

export function resolveManagedFileContents({
  sourceDir,
  relativePath,
  adapterKey,
  coreRoot = connectorCoreRoot()
}: {
  sourceDir: string;
  relativePath: string;
  adapterKey: string;
  coreRoot?: string;
}): Buffer {
  if (isConnectorCoreReferencePath(relativePath)) {
    return readConnectorCoreReference({ relativePath, coreRoot });
  }

  if (isConnectorCoreMcpShimPath(relativePath)) {
    const rendered = renderConnectorMcpShim({
      adapterKey,
      coreRoot
    });
    return Buffer.from(rendered, 'utf8');
  }

  if (isConnectorCoreCaptureChangeHookPath({ adapterKey, relativePath })) {
    return Buffer.from(renderConnectorCaptureChangeHook({ adapterKey, coreRoot }), 'utf8');
  }

  const hookType = HOOK_EVENT_TYPES[adapterKey]?.[relativePath];
  if (hookType) {
    assertAdapterKey(adapterKey);
    return Buffer.from(
      renderConnectorCoreScript({
        sourceName: HOOK_EVENT_SOURCE,
        label: 'lifecycle hook',
        substitutions: [
          [CONNECTOR_ADAPTER_KEY_PLACEHOLDER, adapterKey],
          ['__OVERLORD_HOOK_TYPE__', hookType]
        ],
        coreRoot
      }),
      'utf8'
    );
  }

  const command = commandName(adapterKey, relativePath);
  if (command) {
    return Buffer.from(renderConnectorCommand(adapterKey, command, coreRoot), 'utf8');
  }

  if (isConnectorCoreSkillPath(relativePath)) {
    const templatePath = path.join(sourceDir, relativePath);
    if (!existsSync(templatePath)) {
      throw new CliError({
        message: `Adapter skill template missing at ${templatePath}.`
      });
    }
    const rendered = renderConnectorSkill({
      adapterTemplate: readFileSync(templatePath, 'utf8'),
      coreRoot
    });
    return Buffer.from(rendered, 'utf8');
  }

  const sourcePath = path.join(sourceDir, relativePath);
  if (!existsSync(sourcePath)) {
    throw new CliError({
      message: `Declared managed file missing from connector source: ${relativePath}`
    });
  }
  return readFileSync(sourcePath);
}
