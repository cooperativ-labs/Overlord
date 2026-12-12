import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { resolveAgentBinary } from '../agent-binaries.js';
import type { ClaudeCommandRunner } from '../claude-hook-health.js';
import { isStaleContractVersion, readConnectorManifest } from '../connector-manifest.js';
import { CliError } from '../errors.js';

import {
  describeUnmanagedFiles,
  expandInstallPath,
  findOnPath,
  inspectManagedFiles,
  listUnmanagedFiles,
  type ManagedFileResult,
  readInstallState,
  removeObsoleteManagedFiles,
  resolveHome,
  writeInstallState,
  writeManagedFiles
} from './shared.js';

export type SetupResult = {
  agentKey: string;
  agentIdentifier: string;
  installPath: string;
  contractVersion: string;
  files: ManagedFileResult[];
  binaryFound: boolean;
  binaryName: string;
  dryRun: boolean;
  warnings: string[];
};

export type ConnectorReport = {
  agentKey: string;
  installed: boolean;
  healthy: boolean;
  installPath: string;
  binaryName: string;
  binaryFound: boolean;
  staleContractVersion: boolean;
  problems: string[];
  /** Non-fatal findings, such as a harness newer than the connector was verified against. */
  warnings: string[];
};

export type HarnessInstallOptions = {
  home?: string;
  configureCodexPermissions?: boolean;
  dryRun?: boolean;
  /** Materialize the connector package here without installing or configuring the host agent. */
  exportPath?: string;
  /** Claude CLI runner (tests inject one; default spawns `claude`). */
  claudeRunner?: ClaudeCommandRunner;
};

export type HarnessStatusOptions = Pick<HarnessInstallOptions, 'home' | 'claudeRunner'>;

/**
 * Setup and doctor for one harness. There is no uninstall: `ovld` has no command for it, and
 * `install` removes the managed files that a newer connector no longer declares.
 */
export type HarnessWriter = {
  agentKey: string;
  install(options?: HarnessInstallOptions): SetupResult;
  status(options?: HarnessStatusOptions): ConnectorReport;
};

export type HarnessBinary = { binaryName: string; binaryFound: boolean };

export type HarnessConfigureContext = HarnessBinary & {
  home: string;
  installPath: string;
  dryRun: boolean;
  configureCodexPermissions: boolean;
  claudeRunner?: ClaudeCommandRunner;
};

export type HarnessInspectContext = HarnessBinary & {
  home: string;
  installPath: string;
  claudeRunner?: ClaudeCommandRunner;
};

/** What differs between harnesses; everything else is shared. */
export type HarnessDefinition = {
  agentKey: string;
  /**
   * The host agent loads every file under the plugin root (skills, hooks, MCP config) rather than
   * only the ones a manifest names. A stray file in such a root is not inert, so setup and doctor
   * name unmanaged files there instead of staying silent.
   */
  loadsWholeTree?: boolean;
  /** Whether `exportPath` can materialize the package without touching the host agent. */
  supportsExport?: boolean;
  /** Register the installed plugin with the host agent. Returns warnings. */
  configure?: (context: HarnessConfigureContext) => string[];
  /** Harness-specific doctor checks on an existing install. */
  inspect?: (context: HarnessInspectContext) => { problems?: string[]; warnings?: string[] };
};

function findBinary(agentKey: string): HarnessBinary {
  const binaryName = resolveAgentBinary(agentKey);
  return { binaryName, binaryFound: findOnPath(binaryName) };
}

export function createHarnessWriter(definition: HarnessDefinition): HarnessWriter {
  return {
    agentKey: definition.agentKey,
    install: (options = {}) => installHarness(definition, options),
    status: (options = {}) => inspectHarness(definition, options)
  };
}

function installHarness(
  { agentKey, loadsWholeTree, supportsExport, configure }: HarnessDefinition,
  {
    home,
    configureCodexPermissions = true,
    dryRun = false,
    exportPath,
    claudeRunner
  }: HarnessInstallOptions
): SetupResult {
  if (exportPath && !supportsExport) {
    throw new CliError({
      message: 'Export mode is currently supported only for the Codex connector.'
    });
  }
  const manifest = readConnectorManifest(agentKey);
  const resolvedHome = resolveHome(home);
  const installPath = exportPath
    ? path.resolve(exportPath)
    : expandInstallPath(manifest.connector.installPath, resolvedHome);

  if (exportPath) {
    mkdirSync(installPath, { recursive: true });
    if (readdirSync(installPath).length > 0) {
      throw new CliError({ message: `Export destination must be empty: ${installPath}` });
    }
  }

  const previousState = readInstallState(agentKey, resolvedHome);
  const removed = removeObsoleteManagedFiles({ manifest, installPath, previousState, dryRun });
  const written = writeManagedFiles({ agentKey, manifest, installPath, dryRun });
  const files = [...removed.files, ...written.files];
  const warnings = [...removed.warnings, ...written.warnings];

  if (!exportPath && loadsWholeTree) {
    const unmanaged = listUnmanagedFiles(installPath, manifest.connector.managedFiles);
    if (unmanaged.length > 0) {
      warnings.push(`${describeUnmanagedFiles(installPath, unmanaged)}. Setup left them in place.`);
    }
  }

  const { binaryName, binaryFound } = findBinary(agentKey);
  if (!binaryFound) {
    warnings.push(
      `Agent binary "${binaryName}" not found on PATH. The connector is installed; ` +
        `install ${binaryName} to launch this agent.`
    );
  }

  if (!exportPath && configure) {
    warnings.push(
      ...configure({
        home: resolvedHome,
        installPath,
        dryRun,
        configureCodexPermissions,
        claudeRunner,
        binaryName,
        binaryFound
      })
    );
  }

  if (!dryRun && !exportPath) {
    writeInstallState({ agentKey, home: resolvedHome, manifest, installPath });
  }

  return {
    agentKey,
    agentIdentifier: manifest.connector.agentIdentifier,
    installPath,
    contractVersion: manifest.contractVersion,
    files,
    binaryFound,
    binaryName,
    dryRun,
    warnings
  };
}

function inspectHarness(
  { agentKey, loadsWholeTree, inspect }: HarnessDefinition,
  { home, claudeRunner }: HarnessStatusOptions
): ConnectorReport {
  const resolvedHome = resolveHome(home);
  const manifest = readConnectorManifest(agentKey);
  const { binaryName, binaryFound } = findBinary(agentKey);
  const state = readInstallState(agentKey, resolvedHome);

  if (!state) {
    return {
      agentKey,
      installed: false,
      healthy: false,
      installPath: expandInstallPath(manifest.connector.installPath, resolvedHome),
      binaryName,
      binaryFound,
      staleContractVersion: false,
      problems: [],
      warnings: []
    };
  }

  const problems: string[] = [];
  const warnings: string[] = [];
  const staleContractVersion = isStaleContractVersion({
    installed: state.contractVersion,
    declared: manifest.contractVersion
  });
  if (staleContractVersion) {
    problems.push(
      `Installed against contract ${state.contractVersion}; connector now declares ` +
        `${manifest.contractVersion}. Re-run \`ovld agent-setup ${agentKey}\`.`
    );
  }

  const declaredInstallPath = expandInstallPath(manifest.connector.installPath, resolvedHome);
  if (path.resolve(state.installPath) !== path.resolve(declaredInstallPath)) {
    problems.push(
      `Installed at ${state.installPath}, but the connector now installs to ` +
        `${declaredInstallPath}, which is where the agent loads it from. ` +
        `Re-run \`ovld agent-setup ${agentKey}\` to move it.`
    );
  } else if (loadsWholeTree) {
    const unmanaged = listUnmanagedFiles(state.installPath, manifest.connector.managedFiles);
    if (unmanaged.length > 0) {
      problems.push(
        `${describeUnmanagedFiles(state.installPath, unmanaged)}. Remove them unless you added them on purpose.`
      );
    }
  }

  problems.push(...inspectManagedFiles({ manifest, state }));

  const harness = inspect?.({
    home: resolvedHome,
    installPath: state.installPath,
    binaryName,
    binaryFound,
    claudeRunner
  });
  problems.push(...(harness?.problems ?? []));
  warnings.push(...(harness?.warnings ?? []));

  return {
    agentKey,
    installed: true,
    healthy: problems.length === 0,
    installPath: state.installPath,
    binaryName,
    binaryFound,
    staleContractVersion,
    problems,
    warnings
  };
}
