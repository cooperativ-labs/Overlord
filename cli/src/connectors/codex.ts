import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { spawnSyncWithoutSecrets } from '../argv-secrets.js';
import { detectCodexVersion, inspectCodexHookTrust } from '../codex-hook-trust.js';
import { writeFileAtomicallyPreservingMode } from '../local-file-storage.js';
import { asRecordOrNull } from '../records.js';

import { mergeCodexConfig, mergeCodexRules } from './codex-config.js';
import { readJsonObject, readUserJsonObject, writeJsonFile } from './shared.js';
import { createHarnessWriter, type HarnessConfigureContext } from './writer.js';

const CODEX_MARKETPLACE_NAME = 'overlord-local';
const CODEX_PLUGIN_KEY = `overlord@${CODEX_MARKETPLACE_NAME}`;

/** Overlord hooks that Codex will skip because the user has not approved this plugin bundle. */
function codexHookTrustProblems({
  home,
  installPath,
  binaryName
}: {
  home: string;
  installPath: string;
  binaryName?: string;
}): string[] {
  return inspectCodexHookTrust({
    codexHome: path.join(home, '.codex'),
    installPath,
    pluginId: CODEX_PLUGIN_KEY,
    marketplaceName: CODEX_MARKETPLACE_NAME,
    codexVersion: detectCodexVersion(binaryName)
  }).problems;
}

/** Merge Codex marketplace, rules, and plugin enablement without clobbering user settings. */
function configureCodexHarness({
  home,
  installPath,
  configureCodexPermissions,
  dryRun
}: HarnessConfigureContext): string[] {
  const warnings: string[] = [];
  const marketplacePath = path.join(home, '.agents', 'plugins', 'marketplace.json');
  const rulesPath = path.join(home, '.codex', 'rules', 'default.rules');
  const configPath = path.join(home, '.codex', 'config.toml');
  const hooksPath = path.join(installPath, '.codex-plugin', 'hooks.json');

  const marketplaceFile = readUserJsonObject(marketplacePath);
  if (marketplaceFile.problem !== null) {
    warnings.push(
      `${marketplaceFile.problem} The Overlord plugin was not registered with Codex. ` +
        `Fix the file, then re-run \`ovld agent-setup codex\`.`
    );
  }
  const currentMarketplace: Record<string, unknown> = marketplaceFile.value ?? {
    name: 'overlord-local',
    interface: { displayName: 'Overlord Local Plugins' },
    plugins: []
  };
  const nextPlugins = Array.isArray(currentMarketplace.plugins)
    ? [...(currentMarketplace.plugins as unknown[])]
    : [];
  const entry = {
    name: 'overlord',
    source: { source: 'local', path: './.codex/plugins/overlord' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Productivity'
  };
  const existingIndex = nextPlugins.findIndex(
    plugin =>
      plugin &&
      typeof plugin === 'object' &&
      (plugin as Record<string, unknown>).name === 'overlord'
  );
  if (existingIndex === -1) nextPlugins.push(entry);
  else nextPlugins[existingIndex] = entry;

  if (dryRun) {
    if (marketplaceFile.problem === null) {
      warnings.push(`Would update Codex marketplace at ${marketplacePath}.`);
    }
    warnings.push(`Would merge protocol permission rules into ${rulesPath}.`);
    if (configureCodexPermissions) {
      warnings.push(`Would configure Overlord permissions in ${configPath}.`);
    }
    if (marketplaceFile.problem === null) {
      warnings.push(
        `Would run \`codex plugin add ${CODEX_PLUGIN_KEY}\` when the Codex CLI is available.`
      );
    }
    return warnings;
  }

  if (marketplaceFile.problem === null) {
    const currentInterface = asRecordOrNull(currentMarketplace.interface);
    writeJsonFile(marketplacePath, {
      ...currentMarketplace,
      name: currentMarketplace.name ?? 'overlord-local',
      interface: {
        ...currentInterface,
        displayName: currentInterface?.displayName ?? 'Overlord Local Plugins'
      },
      plugins: nextPlugins
    });
  }

  const existingRules = existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : '';
  writeFileAtomicallyPreservingMode(rulesPath, mergeCodexRules(existingRules));

  if (configureCodexPermissions) {
    const existingConfig = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
    writeFileAtomicallyPreservingMode(configPath, mergeCodexConfig(existingConfig));
  }

  // hooks.json is a managed connector file whose commands deliberately use CODEX_PLUGIN_ROOT
  // with an installed-path fallback. Keep the installed manifest identical to its source.
  if (!readJsonObject(hooksPath)) {
    warnings.push(`Codex hook manifest missing or invalid at ${hooksPath}.`);
  }

  // The plugin is added by its marketplace entry, so there is nothing to add without one.
  if (marketplaceFile.problem !== null) return warnings;

  // Codex resolves the personal marketplace and its plugin cache from HOME, so it must see the
  // same home this setup wrote the marketplace into.
  const codexAdd = spawnSyncWithoutSecrets('codex', ['plugin', 'add', CODEX_PLUGIN_KEY], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, HOME: home }
  });
  if (codexAdd.error && (codexAdd.error as NodeJS.ErrnoException).code === 'ENOENT') {
    warnings.push(
      `Codex CLI not found on PATH — wrote the marketplace but could not install the plugin. ` +
        `Run \`codex plugin add ${CODEX_PLUGIN_KEY}\` once Codex is installed.`
    );
  } else if (codexAdd.status !== 0) {
    const output = `${codexAdd.stdout ?? ''}${codexAdd.stderr ?? ''}`;
    if (!/already/i.test(output)) {
      warnings.push(
        `Could not install the Codex plugin via the Codex CLI. Re-run \`ovld agent-setup codex\` to retry.`
      );
      return warnings;
    }
  }

  if (!codexAdd.error) {
    // Codex pins hook approval to the installed plugin bundle, so a fresh install or an
    // update leaves Overlord's hooks unapproved until the user reviews them in `/hooks`.
    warnings.push(...codexHookTrustProblems({ home, installPath }));
  }

  return warnings;
}

export const codexWriter = createHarnessWriter({
  agentKey: 'codex',
  supportsExport: true,
  configure: configureCodexHarness,
  inspect: ({ home, installPath, binaryName, binaryFound }) => ({
    problems: binaryFound ? codexHookTrustProblems({ home, installPath, binaryName }) : []
  })
});
