import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveManagedFileContents } from '../src/connector-core-render.ts';
import {
  inspectConnector,
  listAvailableConnectors,
  readConnectorManifest,
  setupAllConnectors,
  setupConnector
} from '../src/connectors.ts';
import { harnessVersionGates } from '../src/harness-version.ts';

/**
 * Snapshots of everything `ovld agent-setup <agent>` writes, per harness: the file tree, each
 * file's contents, the harness CLI calls, and what setup and doctor report.
 *
 * Managed connector files are compared byte for byte with their rendered source and shown as
 * `(managed source)`, so a connector release does not churn the snapshot. Every other file, such
 * as a user setting that setup merges into, is shown in full.
 *
 * Update after an intended change, from `cli/`:
 *   node --import tsx --test --test-update-snapshots test/connector-setup-tree.test.ts
 */

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const OBSOLETE_UNCHANGED = 'obsolete/unchanged.txt';
const OBSOLETE_MODIFIED = 'obsolete/modified.txt';
const OBSOLETE_OUTSIDE = '../outside.txt';

/** User-owned files present before setup, so each snapshot also shows what a merge preserves. */
const USER_FILES: Record<string, Record<string, string>> = {
  antigravity: {
    '.gemini/config/plugins/overlord/skills/user-skill/SKILL.md': '# User skill\n'
  },
  claude: {
    '.claude/settings.json': `${JSON.stringify({
      enabledPlugins: { 'overlord@overlord-local': true },
      theme: 'dark'
    })}\n`
  },
  codex: {
    '.agents/plugins/marketplace.json': `${JSON.stringify({
      name: 'user-marketplace',
      interface: { displayName: 'User Plugins' },
      plugins: [{ name: 'user-plugin' }, { name: 'overlord', source: 'stale' }]
    })}\n`,
    '.codex/AGENTS.md': '# My instructions\n',
    '.codex/config.toml':
      'model = "gpt-5"\n\n[features]\njs_repl = true\n\n[permissions.personal]\nextends = ":workspace"\n',
    '.codex/rules/default.rules': 'prefix_rule(pattern = ["ls"], decision = "allow")\n'
  },
  'codex-app-server': {},
  cursor: {
    '.cursor/hooks.json': `${JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: 'user-stop.sh' }], beforeShellExecution: [{ command: 'user.sh' }] }
    })}\n`,
    '.cursor/settings.json': `${JSON.stringify({
      editor: { tabSize: 2 },
      permissions: { allow: ['Shell(ls)'], deny: ['Shell(rm)'] }
    })}\n`
  },
  pi: { '.pi/agent/settings.json': '{"theme":"dark"}\n' }
};

type Sandbox = { home: string; root: string; calls: () => string[] };

function writeFile(filePath: string, contents: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents);
}

function sha256(contents: Buffer | string): string {
  return createHash('sha256').update(contents).digest('hex');
}

/** A temporary home plus, when `binaries` is set, stand-ins for each harness CLI on PATH. */
function withSandbox(
  { agentKey, binaries = true }: { agentKey?: string; binaries?: boolean },
  run: (sandbox: Sandbox) => void
): void {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ovld-setup-tree-')));
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const logPath = path.join(root, 'calls.log');
  mkdirSync(home);
  mkdirSync(binDir);
  if (agentKey) {
    for (const [relativePath, contents] of Object.entries(USER_FILES[agentKey] ?? {})) {
      writeFile(path.join(home, relativePath), contents);
    }
  }
  if (binaries) {
    const versions: Record<string, string> = {
      agent: '1.0.0',
      agy: '0.1.0',
      claude: harnessVersionGates('claude').verified ?? '99.0.0',
      codex: '0.171.0',
      pi: '1.0.0'
    };
    for (const [name, version] of Object.entries(versions)) {
      const target = path.join(binDir, name);
      writeFileSync(
        target,
        [
          '#!/bin/sh',
          `echo "${name} $*" >> "${logPath}"`,
          `if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi`,
          'if [ "$1 $2" = "mcp get" ]; then echo "Status: Connected"; exit 0; fi',
          // A harness CLI rejects a second add or install of the same entry.
          `key="${root}/done-$(echo "${name} $*" | /usr/bin/tr -c 'a-z0-9' '-')"`,
          'if [ -e "$key" ]; then echo "already exists"; exit 1; fi',
          ': > "$key"',
          ''
        ].join('\n')
      );
      chmodSync(target, 0o755);
    }
  }
  const previousPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
    run({
      home,
      root,
      calls: () => {
        if (!existsSync(logPath)) return [];
        const lines = readFileSync(logPath, 'utf8').trim().split('\n');
        rmSync(logPath);
        return lines;
      }
    });
  } finally {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
}

/** Every file under `root`, `+x` when executable, with its contents or its managed source. */
function describeTree({
  agentKey,
  root,
  installPath
}: {
  agentKey: string;
  root: string;
  installPath: string;
}): string {
  const managed = new Set(readConnectorManifest(agentKey).connector.managedFiles);
  const sourceDir = path.join(repoRoot, 'connectors', 'adapters', agentKey);
  const lines: string[] = [];
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .sort();
  for (const file of files) {
    const contents = readFileSync(file);
    const managedPath = path.relative(installPath, file);
    const heading = `${statSync(file).mode & 0o100 ? '+x ' : ''}${path.relative(root, file)}`;
    if (managed.has(managedPath)) {
      const expected = resolveManagedFileContents({
        sourceDir,
        relativePath: managedPath,
        adapterKey: agentKey
      });
      assert.ok(contents.equals(expected), `${managedPath} must equal its rendered source`);
      lines.push(`${heading} (managed source)`);
      continue;
    }
    lines.push(heading);
    const text =
      file.includes(`${path.sep}.ovld${path.sep}connectors${path.sep}`) && file.endsWith('.json')
        ? describeInstallState({ text: contents.toString('utf8'), installPath })
        : contents.toString('utf8');
    lines.push(...text.split('\n').map(line => `  | ${line}`));
  }
  return lines.join('\n');
}

/**
 * The install record. Values that change with every connector release (contract version, timestamp
 * and file hashes) are checked here and shown as placeholders.
 */
function describeInstallState({
  text,
  installPath
}: {
  text: string;
  installPath: string;
}): string {
  const state = JSON.parse(text) as {
    agentKey: string;
    contractVersion: string;
    installedAt: string;
    files: Array<{ path: string; sha256: string }>;
  };
  const manifest = readConnectorManifest(state.agentKey);
  assert.equal(text, `${JSON.stringify(state, null, 2)}\n`);
  assert.equal(state.contractVersion, manifest.contractVersion);
  assert.match(state.installedAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  assert.deepEqual(
    state.files,
    manifest.connector.managedFiles.map(relativePath => ({
      path: relativePath,
      sha256: sha256(readFileSync(path.join(installPath, relativePath)))
    }))
  );
  return JSON.stringify(
    {
      ...state,
      contractVersion: '<declared>',
      installedAt: '<timestamp>',
      files: '<every managed file with its sha256>'
    },
    null,
    2
  );
}

function section(title: string, body: unknown): string {
  return `## ${title}\n${typeof body === 'string' ? body : JSON.stringify(body, null, 2)}`;
}

/** `setupConnector`'s result with one line per file. */
function describeResult(result: ReturnType<typeof setupConnector>): string {
  const { files, contractVersion, ...rest } = result;
  assert.equal(contractVersion, readConnectorManifest(result.agentKey).contractVersion);
  return [
    JSON.stringify(rest, null, 2),
    ...files.map(file => `${file.action}${file.executable ? ' +x' : ''} ${file.path}`)
  ].join('\n');
}

const asText = [(value: unknown): string => String(value)];

function normalize(text: string, { root }: Sandbox): string {
  return text.replaceAll(root, '<sandbox>');
}

test('every shipped connector has a setup snapshot', () => {
  assert.deepEqual(listAvailableConnectors(), Object.keys(USER_FILES).sort());
});

for (const agentKey of Object.keys(USER_FILES)) {
  test(`${agentKey}: first setup and doctor`, t => {
    withSandbox({ agentKey }, sandbox => {
      const { home, calls } = sandbox;
      const result = setupConnector({ agentKey, home });
      const setupCalls = calls();
      const report = inspectConnector({ agentKey, home });
      const text = [
        section('result', describeResult(result)),
        section('harness CLI calls', setupCalls),
        section('doctor', report),
        section('doctor harness CLI calls', calls()),
        section('home', describeTree({ agentKey, root: home, installPath: result.installPath }))
      ].join('\n');
      t.assert.snapshot(normalize(text, sandbox), { serializers: asText });
    });
  });

  test(`${agentKey}: repeat setup removes obsolete managed files`, t => {
    withSandbox({ agentKey }, sandbox => {
      const { home, calls } = sandbox;
      const { installPath } = setupConnector({ agentKey, home });
      const statePath = path.join(home, '.ovld', 'connectors', `${agentKey}.json`);
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      const original = 'shipped by an older connector\n';
      for (const relativePath of [OBSOLETE_UNCHANGED, OBSOLETE_MODIFIED, OBSOLETE_OUTSIDE]) {
        writeFile(path.join(installPath, relativePath), original);
        state.files.push({ path: relativePath, sha256: sha256(original) });
      }
      writeFileSync(path.join(installPath, OBSOLETE_MODIFIED), `${original}user edit\n`);
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
      calls();

      const staleReport = inspectConnector({ agentKey, home });
      calls();
      const dryRun = setupConnector({ agentKey, home, dryRun: true });
      const dryRunCalls = calls();
      assert.ok(existsSync(path.join(installPath, OBSOLETE_UNCHANGED)), 'dry run removes nothing');
      const result = setupConnector({ agentKey, home });
      const text = [
        section('doctor before', staleReport),
        section('dry run', describeResult(dryRun)),
        section('dry run harness CLI calls', dryRunCalls),
        section('result', describeResult(result)),
        section('harness CLI calls', calls()),
        section('home', describeTree({ agentKey, root: home, installPath }))
      ].join('\n');
      t.assert.snapshot(normalize(text, sandbox), { serializers: asText });
    });
  });

  test(`${agentKey}: dry run and setup without the harness CLI`, t => {
    withSandbox({ binaries: false }, sandbox => {
      const { home } = sandbox;
      const notInstalled = inspectConnector({ agentKey, home });
      const dryRun = setupConnector({ agentKey, home, dryRun: true });
      assert.deepEqual(readdirSync(home), [], 'dry run writes nothing');
      const result = setupConnector({ agentKey, home });
      const text = [
        section('doctor before', notInstalled),
        section('dry run', describeResult(dryRun)),
        section('result', describeResult(result)),
        section('doctor after', inspectConnector({ agentKey, home })),
        section('home', describeTree({ agentKey, root: home, installPath: result.installPath }))
      ].join('\n');
      t.assert.snapshot(normalize(text, sandbox), { serializers: asText });
    });
  });
}

/** Settings files setup merges into, with text a strict JSON parser rejects. */
const UNPARSEABLE_SETTINGS: Array<{ agentKey: string; file: string; other: string }> = [
  { agentKey: 'cursor', file: '.cursor/settings.json', other: '.cursor/hooks.json' },
  { agentKey: 'cursor', file: '.cursor/hooks.json', other: '.cursor/settings.json' },
  {
    agentKey: 'codex',
    file: '.agents/plugins/marketplace.json',
    other: '.codex/rules/default.rules'
  }
];

for (const { agentKey, file, other } of UNPARSEABLE_SETTINGS) {
  test(`${agentKey}: setup leaves an unparseable ${file} untouched and warns`, () => {
    for (const contents of [
      '{\n  // my settings\n  "editor": { "tabSize": 2 }\n}\n',
      '{ "editor": { "tabSize": 2 }, }\n',
      '["not", "an", "object"]\n',
      ''
    ]) {
      withSandbox({ agentKey }, ({ home, calls }) => {
        const target = path.join(home, file);
        const otherPath = path.join(home, other);
        writeFile(target, contents);
        const otherBefore = readFileSync(otherPath, 'utf8');

        for (const dryRun of [true, false]) {
          const { warnings } = setupConnector({ agentKey, home, dryRun });
          assert.equal(readFileSync(target, 'utf8'), contents);
          const naming = warnings.filter(warning => warning.includes(target));
          assert.equal(naming.length, 1, warnings.join('; '));
          assert.match(naming[0] ?? '', /^Left .* unchanged because/);
          assert.ok(
            calls().every(call => !call.startsWith('codex plugin add')),
            'the plugin is not added without its marketplace entry'
          );
        }
        assert.notEqual(readFileSync(otherPath, 'utf8'), otherBefore, `${other} is still merged`);
      });
    }
  });
}

test('codex: setup keeps marketplace fields it does not manage', () => {
  withSandbox({ agentKey: 'codex' }, ({ home }) => {
    const target = path.join(home, '.agents/plugins/marketplace.json');
    writeFile(
      target,
      JSON.stringify({
        name: 'user-marketplace',
        version: 2,
        interface: { displayName: 'User Plugins', shortDescription: 'Mine' },
        owner: { name: 'User' },
        plugins: [{ name: 'user-plugin' }]
      })
    );

    setupConnector({ agentKey: 'codex', home });

    const { plugins, ...rest } = JSON.parse(readFileSync(target, 'utf8'));
    assert.deepEqual(rest, {
      name: 'user-marketplace',
      version: 2,
      interface: { displayName: 'User Plugins', shortDescription: 'Mine' },
      owner: { name: 'User' }
    });
    assert.deepEqual(
      plugins.map((plugin: { name: string }) => plugin.name),
      ['user-plugin', 'overlord']
    );
  });
});

test('codex: export and setup without permission configuration', t => {
  withSandbox({ agentKey: 'codex' }, sandbox => {
    const { home, root, calls } = sandbox;
    const exportPath = path.join(root, 'export');
    const exported = setupConnector({ agentKey: 'codex', home, exportPath });
    const exportCalls = calls();
    const withoutPermissions = setupConnector({
      agentKey: 'codex',
      home,
      configureCodexPermissions: false
    });
    const text = [
      section('export', describeResult(exported)),
      section('export harness CLI calls', exportCalls),
      section(
        'export tree',
        describeTree({ agentKey: 'codex', root: exportPath, installPath: exportPath })
      ),
      section('setup without permissions', withoutPermissions.warnings),
      section('config.toml', readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'))
    ].join('\n');
    t.assert.snapshot(normalize(text, sandbox), { serializers: asText });

    assert.throws(
      () => setupConnector({ agentKey: 'codex', home, exportPath }),
      /Export destination must be empty/
    );
    for (const agentKey of ['cursor', 'unknown']) {
      assert.throws(
        () => setupConnector({ agentKey, home, exportPath }),
        /Export mode is currently supported only for the Codex connector/
      );
    }
  });
});

test('setup covers every connector, and a connector without harness steps still installs', () => {
  withSandbox({ binaries: false }, ({ home, root }) => {
    assert.deepEqual(
      setupAllConnectors({ home, dryRun: true }).map(result => result.agentKey),
      listAvailableConnectors()
    );
    for (const run of [setupConnector, inspectConnector]) {
      assert.throws(() => run({ agentKey: 'unknown', home }), /Unknown connector: unknown/);
    }

    const adapters = path.join(root, 'connectors', 'adapters');
    writeFile(path.join(adapters, 'custom', 'README.md'), '# Custom\n');
    writeFile(
      path.join(adapters, 'custom', 'conformance-manifest.yaml'),
      'contractVersion: "1.0.0"\nconnector:\n  installPath: "~/.custom"\n  managedFiles:\n    - "README.md"\n'
    );
    const previous = process.env.OVERLORD_CONNECTORS_DIR;
    process.env.OVERLORD_CONNECTORS_DIR = adapters;
    try {
      const result = setupConnector({ agentKey: 'custom', home });
      assert.equal(readFileSync(path.join(home, '.custom', 'README.md'), 'utf8'), '# Custom\n');
      assert.equal(result.binaryName, 'custom');
      assert.ok(inspectConnector({ agentKey: 'custom', home }).healthy);
    } finally {
      if (previous === undefined) delete process.env.OVERLORD_CONNECTORS_DIR;
      else process.env.OVERLORD_CONNECTORS_DIR = previous;
    }
  });
});
