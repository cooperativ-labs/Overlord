import path from 'node:path';

import {
  CLAUDE_MARKETPLACE_NAME,
  CLAUDE_PLUGIN_KEY,
  defaultClaudeRunner,
  inspectClaudeHookHealth
} from '../claude-hook-health.js';

import { harnessVersionFromResult } from '../harness-version.js';

import { applyClaudePermissionDefaults } from './claude-permissions.js';
import { writeJsonFile } from './shared.js';
import { createHarnessWriter, type HarnessConfigureContext } from './writer.js';

/**
 * The local marketplace manifest (`.claude-plugin/marketplace.json`) that lists the Overlord
 * plugin. `relativeSource` is the plugin directory relative to the marketplace root, starting
 * with `./`. `yarn connectors:claude:check` strict-validates this same shape.
 */
export function buildClaudeMarketplaceManifest(relativeSource: string) {
  return {
    name: CLAUDE_MARKETPLACE_NAME,
    owner: { name: 'Cooperativ' },
    metadata: { description: 'Overlord local plugin marketplace.' },
    plugins: [
      {
        name: 'overlord',
        source: relativeSource,
        description: 'Overlord mission protocol workflow for Claude Code.'
      }
    ]
  };
}

/**
 * Register the Overlord plugin with Claude Code. Unlike Cursor and Codex, Claude
 * Code never auto-discovers a plugin merely dropped into `~/.claude/plugins`; it
 * only loads plugins published through a registered marketplace. So we build a
 * local marketplace whose single plugin entry points at the freshly-installed
 * plugin tree (`installPath`), then drive the Claude CLI to add the marketplace
 * and install + enable the plugin. The CLI writes the same files (`config dir`'s
 * `known_marketplaces.json`, `installed_plugins.json`, and `enabledPlugins` in
 * `settings.json`) it would on an interactive `/plugin install`, so the result
 * is identical to a hand-installed plugin.
 *
 * `installPath` ends in `plugins/overlord`; its grandparent is the marketplace
 * root that holds `.claude-plugin/marketplace.json`. The plugin `source` must be
 * a path relative to that root — Claude rejects absolute sources.
 */
function configureClaudeHarness({
  home,
  installPath,
  dryRun,
  claudeRunner,
  binaryFound
}: HarnessConfigureContext): string[] {
  const warnings: string[] = [];
  const marketplaceRoot = path.dirname(path.dirname(installPath));
  const marketplacePath = path.join(marketplaceRoot, '.claude-plugin', 'marketplace.json');
  const relativeSource = `./${path.relative(marketplaceRoot, installPath).split(path.sep).join('/')}`;
  const configDir = path.join(home, '.claude');

  const overlordClaudeRoot = path.dirname(marketplaceRoot);

  const marketplace = buildClaudeMarketplaceManifest(relativeSource);

  if (dryRun) {
    warnings.push(`Would write Claude marketplace manifest at ${marketplacePath}.`);
    warnings.push(
      `Would run \`claude plugin marketplace add\` and \`claude plugin install ${CLAUDE_PLUGIN_KEY}\` ` +
        `when the Claude CLI is available.`
    );
    // `claude --version` is read-only, so a dry run can still say which rules it would add.
    if (!binaryFound && !claudeRunner) return warnings;
    const version = harnessVersionFromResult(
      (claudeRunner ?? defaultClaudeRunner({ configDir }))(['--version'])
    );
    warnings.push(
      ...applyClaudePermissionDefaults({
        configDir,
        overlordClaudeRoot,
        claudeVersion: version,
        dryRun: true
      }).messages
    );
    return warnings;
  }

  writeJsonFile(marketplacePath, marketplace);

  // Pin the CLI to the same home we installed into so the marketplace and
  // plugin land in this home's config dir rather than the caller's real one.
  const runClaude = claudeRunner ?? defaultClaudeRunner({ configDir });

  const add = runClaude(['plugin', 'marketplace', 'add', marketplaceRoot]);
  if (add.error && (add.error as NodeJS.ErrnoException).code === 'ENOENT') {
    warnings.push(
      `Claude CLI not found on PATH — wrote the marketplace but could not install the plugin. ` +
        `Run \`claude plugin marketplace add ${marketplaceRoot}\` then ` +
        `\`claude plugin install ${CLAUDE_PLUGIN_KEY}\` once Claude Code is installed.`
    );
    return warnings;
  }
  // `marketplace add` fails when the marketplace already exists; refresh it from
  // source instead so re-running `ovld agent-setup claude` picks up plugin changes.
  if (add.status !== 0) {
    const output = `${add.stdout ?? ''}${add.stderr ?? ''}`;
    if (/already|exists/i.test(output)) {
      runClaude(['plugin', 'marketplace', 'update', CLAUDE_MARKETPLACE_NAME]);
    } else {
      warnings.push(
        `Could not register the Claude marketplace. Re-run \`ovld agent-setup claude\` to retry.`
      );
      return warnings;
    }
  }

  const install = runClaude(['plugin', 'install', CLAUDE_PLUGIN_KEY, '--scope', 'user']);
  if (install.status !== 0) {
    const output = `${install.stdout ?? ''}${install.stderr ?? ''}`;
    if (/already/i.test(output)) {
      // Already installed — refresh the cached copy so file edits take effect.
      runClaude(['plugin', 'update', CLAUDE_PLUGIN_KEY]);
    } else {
      warnings.push(
        `Could not install the Claude plugin via the Claude CLI. Re-run \`ovld agent-setup claude\` to retry.`
      );
    }
  }

  // The plugin's hooks are `mcp_tool` calls to its bundled `overlord-hooks` server. Verify the
  // version floor, the plugin, and that the server actually connects, so a broken install is
  // reported here rather than discovered as silently missing activity.
  const health = inspectClaudeHookHealth({ configDir, run: runClaude });
  warnings.push(...health.problems, ...health.warnings);

  // Ask before destructive Overlord MCP tools (claude-permissions.ts). Only rules Overlord
  // added are ever removed, and a user's own rules are left as they are.
  warnings.push(
    ...applyClaudePermissionDefaults({
      configDir,
      overlordClaudeRoot,
      claudeVersion: health.version,
      dryRun: false
    }).messages
  );

  return warnings;
}

export const claudeWriter = createHarnessWriter({
  agentKey: 'claude',
  configure: configureClaudeHarness,
  inspect: ({ home, binaryName, binaryFound, claudeRunner }) => {
    if (!binaryFound && !claudeRunner) return {};
    const configDir = path.join(home, '.claude');
    return inspectClaudeHookHealth({
      configDir,
      run: claudeRunner ?? defaultClaudeRunner({ binary: binaryName, configDir })
    });
  }
});
