import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  connectorCommandDirectory,
  connectorCoreCommandsRoot,
  resolveManagedFileContents
} from '../cli/src/connector-core-render.ts';
import { readConnectorManifest } from '../cli/src/connectors.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coreRoot = path.join(repo, 'connectors/core/overlord-mission');
const commands = readdirSync(connectorCoreCommandsRoot(coreRoot)).filter(file =>
  file.endsWith('.md')
);
assert.ok(commands.length > 0, 'No canonical slash commands found.');

for (const adapterKey of ['claude', 'cursor', 'antigravity']) {
  const directory = connectorCommandDirectory(adapterKey);
  assert.ok(directory, `Missing ${adapterKey} slash command overlay.`);
  const sourceDir = path.join(repo, 'connectors/adapters', adapterKey);
  const nativeDirectory = path.join(sourceDir, directory);
  if (existsSync(nativeDirectory)) {
    const copies = readdirSync(nativeDirectory).filter(file => file.endsWith('.md'));
    assert.deepEqual(copies, [], `Remove adapter-local command copies from ${nativeDirectory}.`);
  }

  const manifest = readConnectorManifest(adapterKey);
  const managed = manifest.connector.managedFiles.filter(
    file => path.posix.dirname(file) === directory && file.endsWith('.md')
  );
  assert.deepEqual(
    managed.sort(),
    commands.map(file => `${directory}/${file}`).sort(),
    `${adapterKey} managed slash commands must match the canonical sources.`
  );

  for (const relativePath of managed) {
    resolveManagedFileContents({ sourceDir, relativePath, adapterKey, coreRoot });
  }
}

process.stdout.write(
  'Claude, Cursor and Antigravity slash commands render from the canonical sources.\n'
);
