import { antigravityWriter } from './connectors/antigravity.js';
import { claudeWriter } from './connectors/claude.js';
import { codexWriter } from './connectors/codex.js';
import { codexAppServerWriter } from './connectors/codex-app-server.js';
import { cursorWriter } from './connectors/cursor.js';
import { piWriter } from './connectors/pi.js';
import {
  type ConnectorReport,
  createHarnessWriter,
  type HarnessInstallOptions,
  type HarnessStatusOptions,
  type HarnessWriter,
  type SetupResult
} from './connectors/writer.js';
import { listAvailableConnectors } from './connector-manifest.js';
import { CliError } from './errors.js';

export {
  contractMajorVersion,
  isStaleContractVersion,
  listAvailableConnectors,
  parseConnectorManifestYaml,
  readConnectorManifest
} from './connector-manifest.js';
export { buildClaudeMarketplaceManifest } from './connectors/claude.js';
export { mergeCodexConfig } from './connectors/codex-config.js';
export { resolveHome } from './connectors/shared.js';
export type { SetupResult } from './connectors/writer.js';

/**
 * Connector setup/doctor for the Connector Layer (see contract/architecture.md →
 * Connector Layer). `ovld agent-setup <agent>` materializes a connector adapter's declared
 * `managedFiles` into the agent's native plugin install path. Adapter skill templates,
 * core references, and shared connector scripts are rendered from `connectors/core/`
 * at install time. Setup records a local
 * install manifest so `ovld doctor` can detect stale, missing, or
 * modified files. Installs are idempotent and never touch files outside the
 * connector's own install path.
 *
 * This module maps each harness to its writer. The shared steps live in `connectors/writer.ts` and
 * `connectors/shared.ts`; what is specific to a harness lives in `connectors/<harness>.ts`.
 */
const HARNESS_WRITERS: ReadonlyMap<string, HarnessWriter> = new Map(
  [antigravityWriter, claudeWriter, codexWriter, codexAppServerWriter, cursorWriter, piWriter].map(
    writer => [writer.agentKey, writer]
  )
);

/** A connector with a manifest and no writer of its own gets the shared steps only. */
function harnessWriter(agentKey: string): HarnessWriter {
  return HARNESS_WRITERS.get(agentKey) ?? createHarnessWriter({ agentKey });
}

export function setupConnector({
  agentKey,
  ...options
}: { agentKey: string } & HarnessInstallOptions): SetupResult {
  return harnessWriter(agentKey).install(options);
}

export function setupAllConnectors({
  home,
  configureCodexPermissions = true,
  dryRun = false
}: {
  home?: string;
  configureCodexPermissions?: boolean;
  dryRun?: boolean;
}): SetupResult[] {
  const agents = listAvailableConnectors();
  if (agents.length === 0) {
    throw new CliError({ message: 'No connector adapters found under connectors/adapters.' });
  }
  return agents.map(agentKey =>
    setupConnector({ agentKey, home, configureCodexPermissions, dryRun })
  );
}

/** Inspect one connector's local install for `ovld doctor`. */
export function inspectConnector({
  agentKey,
  ...options
}: { agentKey: string } & HarnessStatusOptions): ConnectorReport {
  return harnessWriter(agentKey).status(options);
}
