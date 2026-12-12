import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveRepoPath } from './config.js';
import { CliError } from './errors.js';

/** Connector adapter discovery and conformance-manifest reading. */

export type ConnectorManifest = {
  contractVersion: string;
  componentType: string;
  componentKey: string;
  label?: string;
  description?: string;
  connector: {
    agentIdentifier: string;
    installPath: string;
    managedFiles: string[];
  };
};

/**
 * Locate the connector adapter source tree. The CLI package ships a copy under
 * `dist/connectors`, but source checkouts and development overrides are also
 * supported. The packaged path is relative to this module, so this file must stay
 * at the top level of `cli/src`.
 */
function connectorsRoot(): string {
  const override = process.env.OVERLORD_CONNECTORS_DIR;
  if (override) return override;

  const packaged = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'connectors',
    'adapters'
  );
  if (existsSync(packaged)) return packaged;

  let dir = process.cwd();
  while (true) {
    const candidate = path.join(dir, 'connectors', 'adapters');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return resolveRepoPath('connectors/adapters');
}

export function connectorDir(agentKey: string): string {
  return path.join(connectorsRoot(), agentKey);
}

function manifestPath(agentKey: string): string {
  return path.join(connectorDir(agentKey), 'conformance-manifest.yaml');
}

/** List connector adapter keys that ship a conformance manifest on disk. */
export function listAvailableConnectors(): string[] {
  const root = connectorsRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => existsSync(manifestPath(name)))
    .sort();
}

/**
 * Minimal YAML reader for connector conformance manifests. Supports the
 * constrained subset these manifests use: top-level scalars, one nested map
 * (`connector:`), and scalar sequences. It is intentionally not a general YAML
 * parser — manifests are controlled, contract-governed artifacts.
 */
export function parseConnectorManifestYaml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  type Frame = { indent: number; container: Record<string, unknown> | unknown[] };
  const stack: Frame[] = [{ indent: 0, container: root }];
  let pending: { parent: Record<string, unknown>; key: string; indent: number } | null = null;

  const parseScalar = (raw: string): string => {
    const value = raw.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      return value.slice(1, -1);
    }
    return value;
  };

  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (pending) {
      if (indent > pending.indent) {
        const container: Record<string, unknown> | unknown[] = trimmed.startsWith('- ') ? [] : {};
        pending.parent[pending.key] = container;
        stack.push({ indent, container });
        pending = null;
      } else {
        pending.parent[pending.key] = '';
        pending = null;
      }
    }

    while (stack.length > 1 && stack[stack.length - 1]!.indent > indent) {
      stack.pop();
    }
    const frame = stack[stack.length - 1]!;

    if (trimmed.startsWith('- ')) {
      if (Array.isArray(frame.container)) {
        frame.container.push(parseScalar(trimmed.slice(2)));
      }
      continue;
    }

    const colon = trimmed.indexOf(':');
    if (colon < 0 || Array.isArray(frame.container)) continue;
    const key = trimmed.slice(0, colon).trim();
    const rest = trimmed.slice(colon + 1).trim();
    if (rest === '') {
      pending = { parent: frame.container, key, indent };
    } else {
      frame.container[key] = parseScalar(rest);
    }
  }

  return root;
}

export function readConnectorManifest(agentKey: string): ConnectorManifest {
  const file = manifestPath(agentKey);
  if (!existsSync(file)) {
    throw new CliError({
      message:
        `Unknown connector: ${agentKey}\n` +
        `Available connectors: ${listAvailableConnectors().join(', ') || '(none)'}`
    });
  }
  const parsed = parseConnectorManifestYaml(readFileSync(file, 'utf8'));
  const connector = (parsed.connector ?? {}) as Record<string, unknown>;
  const asList = (value: unknown): string[] =>
    Array.isArray(value) ? value.map(item => String(item)) : [];

  const installPath = String(connector.installPath ?? '');
  const managedFiles = asList(connector.managedFiles);
  if (!installPath || managedFiles.length === 0) {
    throw new CliError({
      message: `Connector manifest for ${agentKey} is missing installPath or managedFiles.`
    });
  }

  return {
    contractVersion: String(parsed.contractVersion ?? ''),
    componentType: String(parsed.componentType ?? ''),
    componentKey: String(parsed.componentKey ?? agentKey),
    label: parsed.label ? String(parsed.label) : undefined,
    description: parsed.description ? String(parsed.description) : undefined,
    connector: {
      agentIdentifier: String(connector.agentIdentifier ?? agentKey),
      installPath,
      managedFiles
    }
  };
}

/**
 * Major component of a contract version as a connector manifest or install
 * record declares it: `N.M.P` gives `N`, and a former integer version `N` is
 * read as `N.0.0`. Anything else gives `undefined`.
 */
export function contractMajorVersion(version: string): string | undefined {
  const match = /^(0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))?$/.exec(version.trim());
  return match ? match[1] : undefined;
}

/**
 * An install is stale against a connector manifest when the two contract
 * versions have different majors (contract/decisions/0009-manifests-pin-major-version.md).
 * Patch and minor contract changes do not require re-running setup; changed
 * managed files are detected separately. Versions that cannot be read as a
 * contract version are compared as strings, as before.
 */
export function isStaleContractVersion({
  installed,
  declared
}: {
  installed: string;
  declared: string;
}): boolean {
  const installedMajor = contractMajorVersion(installed);
  const declaredMajor = contractMajorVersion(declared);
  if (installedMajor === undefined || declaredMajor === undefined) return installed !== declared;
  return installedMajor !== declaredMajor;
}
