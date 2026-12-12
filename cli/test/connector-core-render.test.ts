import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  objectiveInputs,
  objectiveUpdateFromFlags,
  parseObjectiveArrayInput
} from '../../backend/protocol/objective-input.ts';
import { parseArgs } from '../dist/args.js';
import {
  CONNECTOR_ADAPTER_KEY_PLACEHOLDER,
  CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_PATHS,
  CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_SOURCE,
  CONNECTOR_CORE_MARKER,
  CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH,
  connectorCoreCommandsRoot,
  connectorCoreRoot,
  connectorCoreScriptsRoot,
  managedFileSourceExists,
  renderConnectorCaptureChangeHook,
  renderConnectorMcpShim,
  renderConnectorSkill,
  resolveManagedFileContents,
  stripMarkdownFrontmatter
} from '../dist/connector-core-render.js';
import {
  listAvailableConnectors,
  readConnectorManifest,
  setupConnector
} from '../dist/connectors.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

test('renderConnectorSkill interpolates connector core into adapter template', () => {
  const template = [
    '---',
    'name: demo',
    'description: demo adapter',
    '---',
    '',
    CONNECTOR_CORE_MARKER,
    '',
    '## Demo Adapter Notes',
    '- demo note'
  ].join('\n');

  const rendered = renderConnectorSkill({ adapterTemplate: template });
  assert.ok(rendered.startsWith('---\nname: demo'));
  assert.ok(!rendered.includes(CONNECTOR_CORE_MARKER));
  assert.ok(rendered.includes('# Overlord Mission'));
  assert.ok(rendered.includes('## After You Attach'));
  assert.ok(rendered.includes('## Demo Adapter Notes'));
});

test('resolveManagedFileContents reads core reference files from connector core', () => {
  const contents = resolveManagedFileContents({
    sourceDir: path.join(repoRoot, 'connectors', 'adapters', 'cursor'),
    relativePath: 'skills/overlord-mission/reference/cli.md',
    adapterKey: 'cursor'
  }).toString('utf8');

  const coreReference = readFileSync(path.join(connectorCoreRoot(), 'reference', 'cli.md'), 'utf8');
  assert.equal(contents, coreReference);
});

test('setup installs rendered skill with core content and core references', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'ovld-core-render-'));
  try {
    const result = setupConnector({ agentKey: 'cursor', home });
    const skillPath = path.join(result.installPath, 'skills', 'overlord-mission', 'SKILL.md');
    const skill = readFileSync(skillPath, 'utf8');

    assert.ok(!skill.includes(CONNECTOR_CORE_MARKER));
    assert.ok(skill.includes('# Overlord Mission'));
    assert.ok(skill.includes('## Cursor Adapter Notes'));
    assert.ok(!skill.includes('connectors/core/overlord-mission/SKILL.md'));

    const cliReference = readFileSync(
      path.join(result.installPath, 'skills', 'overlord-mission', 'reference', 'cli.md'),
      'utf8'
    );
    const coreCliReference = readFileSync(
      path.join(connectorCoreRoot(), 'reference', 'cli.md'),
      'utf8'
    );
    assert.equal(cliReference, coreCliReference);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('setup renders all eight commands into each harness native command directory', () => {
  const commands = [
    'add-objectives',
    'attach',
    'connect',
    'create',
    'discuss-objective',
    'load',
    'prompt',
    'record-work'
  ];
  assert.equal(
    connectorCoreCommandsRoot(),
    path.join(repoRoot, 'cli/dist/connectors/core/commands')
  );

  for (const [agentKey, directory, agent] of [
    ['claude', 'commands', 'claude-code'],
    ['cursor', 'commands', 'cursor'],
    ['antigravity', 'skills', 'antigravity']
  ] as const) {
    const home = mkdtempSync(path.join(os.tmpdir(), `ovld-commands-${agentKey}-`));
    try {
      const { installPath } = setupConnector({ agentKey, home });
      for (const command of commands) {
        const installed = readFileSync(path.join(installPath, directory, `${command}.md`), 'utf8');
        const core = readFileSync(path.join(connectorCoreCommandsRoot(), `${command}.md`), 'utf8');
        const args = {
          claude: '`$ARGUMENTS`',
          cursor: `the text after \`/${command}\``,
          antigravity: 'the command argument'
        }[agentKey];
        const expected = stripMarkdownFrontmatter(core)
          .trim()
          .replaceAll('{{arguments}}', () => args)
          .replaceAll('{{agent}}', agent);
        assert.equal(stripMarkdownFrontmatter(installed).trim(), expected);
        assert.equal(installed.startsWith('---\ndescription:'), agentKey !== 'cursor');
        assert.equal(installed.includes('argument-hint:'), agentKey === 'claude');
        assert.equal(installed.includes('disable-model-invocation: true'), agentKey === 'claude');
      }

      const loadPath = path.join(installPath, directory, 'load.md');
      const load = readFileSync(loadPath, 'utf8');
      assert.match(load, /load-context --objective-id/);
      assert.match(load, /discuss-objective/);
      writeFileSync(loadPath, 'Stale command from a prior installation.\n');
      setupConnector({ agentKey, home });
      assert.equal(readFileSync(loadPath, 'utf8'), load);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('connectors install one mission skill that recognizes ticket terminology', () => {
  for (const agentKey of ['antigravity', 'claude', 'codex', 'cursor', 'pi'] as const) {
    const manifest = readConnectorManifest(agentKey);
    assert.ok(manifest.connector.managedFiles.includes('skills/overlord-mission/SKILL.md'));
    assert.ok(!manifest.connector.managedFiles.some(file => file.includes('overlord-ticket')));

    const skill = resolveManagedFileContents({
      sourceDir: path.join(repoRoot, 'connectors', 'adapters', agentKey),
      relativePath: 'skills/overlord-mission/SKILL.md',
      adapterKey: agentKey
    }).toString('utf8');
    assert.match(skill, /ticket.*synonym.*mission/i);
    assert.doesNotMatch(skill, /name:\s*overlord-ticket/i);
  }
});

test('Codex plugin fresh install and upgrade package the local bridge without changing auth', t => {
  const home = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? os.tmpdir(), 'codex-package-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const install = () =>
    setupConnector({ agentKey: 'codex', home, configureCodexPermissions: false });
  const fresh = install();
  const manifestPath = path.join(fresh.installPath, '.codex-plugin', 'plugin.json');
  const mcpPath = path.join(fresh.installPath, '.mcp.json');
  const plugin = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(
    plugin.version,
    readFileSync(path.join(repoRoot, 'connectors', 'VERSION'), 'utf8').trim()
  );
  const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
  const bridge = mcp.mcpServers.overlord;
  assert.equal(bridge.command, 'node');
  assert.equal(bridge.env, undefined);
  assert.deepEqual(bridge.env_vars, [
    'OVERLORD_CONTROL_PLANE_SURFACE',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID'
  ]);
  assert.ok(existsSync(path.join(fresh.installPath, bridge.args[0])));
  assert.ok(existsSync(path.join(fresh.installPath, plugin.hooks)));

  const authPath = path.join(home, '.codex', 'auth.json');
  const configPath = path.join(home, '.codex', 'config.toml');
  writeFileSync(authPath, '{}\n');
  writeFileSync(configPath, 'model = "fixture"\n');
  writeFileSync(manifestPath, JSON.stringify({ ...plugin, version: '0.0.1' }));
  assert.equal(install().installPath, fresh.installPath);
  assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).version, plugin.version);
  assert.equal(readFileSync(authPath, 'utf8'), '{}\n');
  assert.equal(readFileSync(configPath, 'utf8'), 'model = "fixture"\n');
});

test('setup renders and executes Codex and Cursor lifecycle wrappers at their original paths', t => {
  const home = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? os.tmpdir(), 'hook-wrapper-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const spy = path.join(bin, 'ovld');
  const payload = JSON.stringify({ prompt: '"quoted"\n${shell}', loop_count: 0 });
  const log = path.join(home, 'hook-invocation');
  writeFileSync(
    spy,
    '#!/bin/sh\nprintf "%s\\n" "$*" > "$LOG"\ncat >> "$LOG"\nprintf \'{"example":true}\\n\'\nexit "${EXIT_STATUS:-0}"\n',
    { mode: 0o700 }
  );
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, LOG: log };

  for (const [agentKey, hooks] of [
    ['codex', [['scripts/user-prompt-submit-hook.sh', 'UserPromptSubmit']]],
    [
      'cursor',
      [
        ['hooks/overlord-user-prompt-submit.sh', 'UserPromptSubmit'],
        ['hooks/overlord-stop.sh', 'Stop']
      ]
    ]
  ] as const) {
    const installed = setupConnector({ agentKey, home, configureCodexPermissions: false });
    for (const [relativePath, hookType] of hooks) {
      const hook = path.join(installed.installPath, relativePath);
      assert.equal(statSync(hook).mode & 0o111, 0o111);
      const invoke = (overrides = {}) =>
        spawnSync(hook, { input: payload, encoding: 'utf8', env: { ...env, ...overrides } });
      const result = invoke();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '{"example":true}\n');
      assert.equal(
        readFileSync(log, 'utf8'),
        `protocol hook-event --agent ${agentKey} --hook-type ${hookType} --hook-output --payload-file -\n${payload}`
      );
      assert.equal(invoke({ EXIT_STATUS: '1' }).stdout, '{}\n');
      assert.equal(invoke({ PATH: '/usr/bin:/bin' }).stdout, '{}\n');
      rmSync(log);
      assert.equal(invoke({ OVERLORD_CONTROL_PLANE_SURFACE: 'codex-app-server' }).stdout, '');
      assert.equal(existsSync(log), false);
    }
  }
});

test('shipped adapter authoring examples conform to the protocol parsers', async () => {
  const checked = new Set<string>();
  for (const adapterKey of listAvailableConnectors()) {
    const manifest = readConnectorManifest(adapterKey);
    for (const relativePath of manifest.connector.managedFiles.filter(file =>
      file.endsWith('.md')
    )) {
      const document = resolveManagedFileContents({
        sourceDir: path.join(repoRoot, 'cli', 'dist', 'connectors', 'adapters', adapterKey),
        relativePath,
        adapterKey
      }).toString('utf8');
      const examples = document
        .replace(/\\\n\s*/g, ' ')
        .matchAll(
          /\bovld protocol (create|prompt|add-objectives|update-objective)(?=\s)([^\x60\n]*)/g
        );
      for (const [, command, example] of examples) {
        const argv = [...example!.matchAll(/'([^']*)'|"([^"]*)"|([^\s]+)/g)].map(
          ([, single, double, bare]) => single ?? double ?? bare!
        );
        const parsed = parseArgs(argv);
        const flags = Object.fromEntries(parsed.flags);
        const label = `${adapterKey}/${relativePath}: ${command}${example}`;
        assert.doesNotMatch(
          Object.keys(flags).join(' '),
          /(?:^| )--(?:objective|objective-file|objective-description(?:-file)?|description(?:-file|-request)?)(?= |$)/,
          label
        );
        const fileInputs = Object.fromEntries(
          Object.keys(flags)
            .filter(flag => flag.endsWith('-file'))
            .map(flag => [
              flag,
              flag === '--objectives-file' ? '[{"instructions":"Worker brief"}]' : 'Example text'
            ])
        );
        const body = { flags, fileInputs, positional: parsed.positional };
        if (command === 'update-objective') {
          assert.ok(flags['--objective-id'], label);
          await objectiveUpdateFromFlags(body, async () => ({ instructionText: 'Original brief' }));
        } else if (command === 'add-objectives') {
          assert.ok(flags['--mission-id'], label);
          assert.ok(parseObjectiveArrayInput(body)?.length, label);
        } else {
          // Command prefixes in prose explain where user-provided flags go.
          if (
            !flags['--objectives-json'] &&
            !flags['--objectives-file'] &&
            !flags['--objective-instructions'] &&
            !flags['--objective-instructions-file'] &&
            !parsed.positional.length
          )
            continue;
          assert.ok(
            flags['--project-id'] || (command === 'create' && flags['--unassigned-to-project']),
            label
          );
          assert.ok(objectiveInputs(body).length, label);
        }
        checked.add(command!);
      }
    }
  }
  assert.deepEqual([...checked].sort(), ['add-objectives', 'create', 'prompt', 'update-objective']);
});

const MCP_SHIM_ADAPTERS = ['claude', 'codex', 'cursor', 'antigravity'] as const;
const CAPTURE_CHANGE_HOOK_ADAPTERS = ['codex', 'cursor'] as const;

test('rendered MCP shims differ from the core source only by the adapter key', () => {
  const coreSource = readFileSync(
    path.join(connectorCoreScriptsRoot(), 'overlord-mcp.mjs'),
    'utf8'
  );
  assert.ok(coreSource.includes(CONNECTOR_ADAPTER_KEY_PLACEHOLDER));

  for (const adapterKey of MCP_SHIM_ADAPTERS) {
    const rendered = renderConnectorMcpShim({ adapterKey });

    // The substitution is the whole contract: byte-for-byte the core file with
    // the placeholder replaced, so the three harnesses cannot drift apart.
    assert.equal(rendered, coreSource.replaceAll(CONNECTOR_ADAPTER_KEY_PLACEHOLDER, adapterKey));
    assert.ok(!rendered.includes(CONNECTOR_ADAPTER_KEY_PLACEHOLDER));
    assert.ok(rendered.startsWith('#!/usr/bin/env node\n'));
    assert.ok(rendered.includes(`const DEFAULT_AGENT = '${adapterKey}';`));
    assert.ok(rendered.includes(`serverInfo: { name: 'overlord-${adapterKey}',`));
    assert.ok(!rendered.includes("from '../"), 'shim must stay standalone (no repo-local imports)');
  }
});

test('shim adapters install a rendered shim that parses as a standalone module', () => {
  for (const adapterKey of MCP_SHIM_ADAPTERS) {
    const manifest = readConnectorManifest(adapterKey);
    assert.ok(
      manifest.connector.managedFiles.includes(CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH),
      `${adapterKey}: manifest should manage ${CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH}`
    );

    const home = mkdtempSync(path.join(os.tmpdir(), `ovld-mcp-shim-${adapterKey}-`));
    try {
      const result = setupConnector({ agentKey: adapterKey, home });
      const shimPath = path.join(result.installPath, CONNECTOR_CORE_MCP_SHIM_RELATIVE_PATH);
      assert.ok(existsSync(shimPath), `${adapterKey}: shim not installed`);
      assert.equal(readFileSync(shimPath, 'utf8'), renderConnectorMcpShim({ adapterKey }));

      const check = spawnSync(process.execPath, ['--check', shimPath], { encoding: 'utf8' });
      assert.equal(check.status, 0, `${adapterKey}: shim failed node --check: ${check.stderr}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('model-facing local shims dispatch both mission render tools through Protocol', () => {
  const tmp = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR || os.tmpdir(), 'ovld-render-'));
  try {
    const ovld = path.join(tmp, 'ovld.cjs');
    writeFileSync(
      ovld,
      `#!/usr/bin/env node
const assert = require('node:assert/strict');
const [protocol, command, ...flags] = process.argv.slice(2);
assert.equal(protocol, 'protocol');
const expectedProjectFlags = ['--project-id', 'Overlord', '--workspace-id', 'coo',
  '--section', 'review', '--offset', '0', '--limit', '2'];
if (command === 'project-missions') {
  assert.deepEqual(flags, expectedProjectFlags);
  console.log(JSON.stringify({ kind: 'project_missions' }));
} else if (command === 'search') {
  assert.deepEqual(flags, ['--query', 'payroll', '--limit', '2',
    '--project-id', 'Overlord', '--workspace-id', 'coo', '--status', 'review']);
  console.log(JSON.stringify({ results: [{ id: 'coo:2' }, { id: 'coo:1' }],
    totalMatchedBeforeLimit: 3 }));
} else {
  assert.equal(command, 'mission-cards');
  assert.equal(flags[0], '--mission-ids-json');
  const refs = JSON.parse(flags[1]);
  console.log(JSON.stringify({ kind: 'mission_card_batch',
    cards: refs.filter(ref => ref !== 'coo:missing').map(displayId => ({ displayId })),
    missing: refs.filter(ref => ref === 'coo:missing')
      .map(ref => ({ ref, reason: 'Mission not found: ' + ref })) }));
}
`,
      { mode: 0o755 }
    );

    const call = (id: number, name: string, args: Record<string, unknown>) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args }
      });
    const input = [
      call(1, 'overlord_render_mission_cards', { missionIds: ['coo:1', 'coo:missing', 'coo:2'] }),
      call(2, 'overlord_render_mission_cards', {
        query: 'payroll',
        projectId: 'Overlord',
        workspaceId: 'coo',
        status: 'review',
        limit: 2
      }),
      call(3, 'overlord_render_project_missions', {
        projectId: 'Overlord',
        workspaceId: 'coo',
        section: 'review',
        offset: 0,
        limit: 2
      }),
      ''
    ].join('\n');

    for (const adapterKey of ['codex', 'cursor', 'antigravity'] as const) {
      const shim = path.join(tmp, `${adapterKey}.mjs`);
      writeFileSync(shim, renderConnectorMcpShim({ adapterKey }));
      const run = spawnSync(process.execPath, [shim], {
        encoding: 'utf8',
        env: { ...process.env, OVLD_BIN: ovld },
        input
      });
      assert.equal(run.status, 0, run.stderr);
      const replies = new Map(
        run.stdout
          .trim()
          .split('\n')
          .map(line => {
            const reply = JSON.parse(line);
            assert.ok(reply.result && !reply.result.isError, line);
            const { structuredContent, content } = reply.result;
            assert.deepEqual(JSON.parse(content[0].text), structuredContent);
            return [reply.id, structuredContent];
          })
      );
      assert.deepEqual(replies.get(1).cards, [{ displayId: 'coo:1' }, { displayId: 'coo:2' }]);
      assert.deepEqual(replies.get(1).missing, [
        { ref: 'coo:missing', reason: 'Mission not found: coo:missing' }
      ]);
      assert.deepEqual(replies.get(2).cards, [{ displayId: 'coo:2' }, { displayId: 'coo:1' }]);
      assert.equal(replies.get(2).totalMatched, 3);
      assert.deepEqual(replies.get(3), { kind: 'project_missions' });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('post-tool capture hooks render from one core template into native managed paths', () => {
  const coreSource = readFileSync(
    path.join(connectorCoreScriptsRoot(), CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_SOURCE),
    'utf8'
  );
  assert.ok(coreSource.includes(CONNECTOR_ADAPTER_KEY_PLACEHOLDER));

  for (const adapterKey of CAPTURE_CHANGE_HOOK_ADAPTERS) {
    const relativePath = CONNECTOR_CORE_CAPTURE_CHANGE_HOOK_PATHS[adapterKey];
    const sourceDir = path.join(repoRoot, 'connectors', 'adapters', adapterKey);
    const manifest = readConnectorManifest(adapterKey);

    assert.ok(manifest.connector.managedFiles.includes(relativePath));
    assert.equal(existsSync(path.join(sourceDir, relativePath)), false);
    assert.equal(managedFileSourceExists({ sourceDir, relativePath, adapterKey }), true);

    const rendered = renderConnectorCaptureChangeHook({ adapterKey });
    assert.equal(rendered, coreSource.replaceAll(CONNECTOR_ADAPTER_KEY_PLACEHOLDER, adapterKey));
    assert.doesNotMatch(rendered, /__OVERLORD_/);
    assert.ok(rendered.includes(`--agent ${adapterKey}`));

    const home = mkdtempSync(path.join(os.tmpdir(), `ovld-capture-hook-${adapterKey}-`));
    try {
      const result = setupConnector({ agentKey: adapterKey, home });
      const installedPath = path.join(result.installPath, relativePath);
      assert.equal(readFileSync(installedPath, 'utf8'), rendered);
      assert.notEqual(
        statSync(installedPath).mode & 0o111,
        0,
        `${relativePath} must be executable`
      );
      const check = spawnSync('/bin/bash', ['-n', installedPath], { encoding: 'utf8' });
      assert.equal(check.status, 0, `${adapterKey}: capture hook syntax: ${check.stderr}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('managed core reference paths do not require adapter-local copies', () => {
  for (const agentKey of ['claude', 'cursor', 'codex'] as const) {
    const manifest = readConnectorManifest(agentKey);
    const sourceDir = path.join(repoRoot, 'connectors', 'adapters', agentKey);
    for (const relativePath of manifest.connector.managedFiles) {
      assert.ok(
        managedFileSourceExists({ sourceDir, relativePath, adapterKey: agentKey }),
        `${agentKey}: missing managed source ${relativePath}`
      );
    }
  }
});
