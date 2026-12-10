import { runnerLaunchedBodySchema } from '@overlord/contract/api';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLatchCreateManifest,
  buildLatchOpenArgs,
  compareLatchProductVersions,
  existingLatchProviderSession,
  formatObjectiveLatchDisplay,
  LATCH_OPEN_AS_MIN_PRODUCT_VERSION,
  LATCH_OPEN_BACKGROUND_MIN_PRODUCT_VERSION,
  latchAttachCommand,
  latchSupportsOpenAs,
  latchSupportsOpenBackground,
  latchViewerFlagForKind,
  mergeProviderSessionIntoMetadata,
  parseLatchCreateReport,
  providerSessionFromMetadata,
  selectLatchAgentLaunch,
  shouldUseLatchProvider,
  stripProviderSessionFromMetadata,
  toExecutionProviderSession
} from './latch-launch.ts';

test('buildLatchCreateManifest runs S through an interactive login shell and keeps overlord source', () => {
  const commandString =
    "cd '/tmp/proj' && export MISSION_ID='coo:1'; 'claude' '--dangerously-skip-permissions'";
  const manifest = buildLatchCreateManifest({
    commandString,
    shell: '/bin/zsh',
    cwd: '/tmp/proj',
    env: { MISSION_ID: 'coo:1', OVERLORD_BACKEND_URL: 'http://127.0.0.1:4310' },
    title: 'Authentication refactor',
    name: 'coo-1',
    commandLabel: 'claude',
    externalRunId: 'req-123'
  });

  assert.equal(manifest.format_version, 1);
  assert.deepEqual(manifest.launch.argv, ['/bin/zsh', '-ilc', commandString]);
  assert.equal(manifest.launch.cwd, '/tmp/proj');
  assert.equal(manifest.launch.env.MISSION_ID, 'coo:1');
  assert.equal(manifest.launch.inherit_env, true);
  assert.equal(manifest.display.title, 'Authentication refactor');
  assert.equal(manifest.display.name, 'coo-1');
  assert.equal(manifest.display.command_label, 'claude');
  assert.deepEqual(manifest.display.source, {
    kind: 'overlord',
    external_run_id: 'req-123'
  });
  // Secrets must live in the body, never as argv fragments beyond the shell wrapper.
  assert.equal(manifest.launch.argv.length, 3);
});

test('buildLatchCreateManifest declares Claude and Codex with their actual argv and login shell', () => {
  for (const agent of ['claude', 'codex'] as const) {
    const argv = [agent, '--model', 'test model', 'prompt with spaces'];
    const agentLaunch = selectLatchAgentLaunch({
      agent,
      argv,
      preLaunchCommands: ['echo preparing', '', 'export READY=yes'],
      extensions: ['agent-launch'],
      shell: '/bin/zsh'
    });
    assert.ok(agentLaunch);
    const manifest = buildLatchCreateManifest({
      commandString: `legacy ${agent} command`,
      agentLaunch,
      shell: '/bin/zsh',
      cwd: '/tmp/project',
      env: { MISSION_ID: 'coo:1036' }
    });
    assert.deepEqual(manifest.launch.argv, argv);
    assert.equal(manifest.launch.agent, agent);
    assert.deepEqual(manifest.launch.login_shell, {
      path: '/bin/zsh',
      prelude: 'echo preparing; export READY=yes'
    });
    assert.equal(manifest.launch.env.MISSION_ID, 'coo:1036');
    assert.equal(manifest.launch.cwd, '/tmp/project');
  }
});

test('structured agent launch requires the extension and an unwrapped supported agent', () => {
  const input = {
    agent: 'claude',
    argv: ['claude', 'prompt'],
    extensions: ['agent-launch'],
    shell: '/bin/zsh'
  };
  assert.equal(selectLatchAgentLaunch({ ...input, extensions: [] }), null);
  assert.equal(selectLatchAgentLaunch({ ...input, agent: 'pi' }), null);
  assert.equal(selectLatchAgentLaunch({ ...input, preCommand: 'agp' }), null);
  assert.equal(selectLatchAgentLaunch({ ...input, shell: 'zsh' }), null);
  assert.equal(selectLatchAgentLaunch({ ...input, argv: ['/bin/zsh', '-ilc', 'claude'] }), null);
  assert.throws(() =>
    buildLatchCreateManifest({
      commandString: 'claude',
      agentLaunch: { agent: 'claude', argv: ['codex'] },
      cwd: '/tmp/project',
      env: {}
    })
  );
});

test('formatObjectiveLatchDisplay uses objective display id as name and title prefix', () => {
  assert.deepEqual(
    formatObjectiveLatchDisplay({
      objectiveDisplayId: 'coo:756.k7xm',
      objectiveTitle: 'Pin execution identity'
    }),
    { name: 'coo:756.k7xm', title: 'coo:756.k7xm — Pin execution identity' }
  );
  assert.deepEqual(formatObjectiveLatchDisplay({ objectiveDisplayId: 'coo:756.k7xm' }), {
    name: 'coo:756.k7xm',
    title: 'coo:756.k7xm'
  });
  const firstRun = formatObjectiveLatchDisplay({
    objectiveDisplayId: 'coo:756.k7xm',
    objectiveTitle: 'Pin execution identity'
  });
  const secondRun = formatObjectiveLatchDisplay({
    objectiveDisplayId: 'coo:756.m2np',
    objectiveTitle: 'Pin execution identity'
  });
  assert.notEqual(firstRun.name, secondRun.name);
  assert.notEqual(firstRun.title, secondRun.title);
});

test('parseLatchCreateReport accepts a well-formed create --json document', () => {
  const report = parseLatchCreateReport(
    JSON.stringify({
      protocolVersion: 2,
      session: {
        id: 'ses_01JTEST',
        name: 'authentication-refactor',
        state: 'running',
        createdAt: '2026-08-12T14:00:00.000Z'
      }
    })
  );
  assert.ok(report);
  assert.equal(report?.session.id, 'ses_01JTEST');
  assert.equal(report?.session.state, 'running');
});

test('parseLatchCreateReport rejects garbage', () => {
  assert.equal(parseLatchCreateReport('not-json'), null);
  assert.equal(parseLatchCreateReport('{"session":{}}'), null);
});

test('toExecutionProviderSession never treats the Latch id as an agent session', () => {
  const mapping = toExecutionProviderSession({
    createReport: {
      protocolVersion: 2,
      session: {
        id: 'ses_01JTEST',
        name: 'n',
        state: 'running',
        createdAt: '2026-08-12T14:00:00.000Z'
      }
    },
    executionTargetId: 'target-1'
  });
  assert.equal(mapping.provider, 'latch');
  assert.equal(mapping.providerSessionId, 'ses_01JTEST');
  assert.equal(mapping.sessionName, 'n');
  assert.equal(mapping.agentSessionId, null);
  assert.equal(mapping.executionTargetId, 'target-1');
});

test('existing Latch environment marker creates a correlation-only provider mapping', () => {
  const mapping = existingLatchProviderSession({
    latchSessionId: ' ses_existing ',
    executionTargetId: 'target_1',
    createdAt: '2026-08-12T15:00:00.000Z'
  });
  assert.deepEqual(mapping, {
    provider: 'latch',
    providerSessionId: 'ses_existing',
    sessionName: null,
    executionTargetId: 'target_1',
    agentSessionId: null,
    createdAt: '2026-08-12T15:00:00.000Z',
    lastObservedState: 'running'
  });
  assert.equal(existingLatchProviderSession({ latchSessionId: '   ' }), null);
});

test('the provider mappings the CLI posts satisfy the RunnerLaunchedBody contract', () => {
  // The runner posts these mappings to POST /api/runner/requests/:id/launched; null
  // fields (no agent session yet, no Latch display name) must validate.
  const created = toExecutionProviderSession({
    createReport: {
      protocolVersion: 2,
      session: {
        id: 'ses_01JTEST',
        name: 'n',
        state: 'running',
        createdAt: '2026-08-12T14:00:00.000Z'
      }
    }
  });
  const inherited = existingLatchProviderSession({ latchSessionId: 'ses_existing' });
  for (const providerSession of [created, inherited]) {
    const parsed = runnerLaunchedBodySchema.safeParse({ providerSession });
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  }
});

test('providerSession metadata round-trips', () => {
  const mapping = {
    provider: 'latch' as const,
    providerSessionId: 'ses_01JTEST',
    sessionName: 'mission-session',
    executionTargetId: 'target-1',
    agentSessionId: null,
    createdAt: '2026-08-12T14:00:00.000Z',
    lastObservedState: 'running'
  };
  const merged = mergeProviderSessionIntoMetadata({
    metadataJson: JSON.stringify({ launchSession: { version: 1 } }),
    providerSession: mapping
  });
  const parsed = JSON.parse(merged) as Record<string, unknown>;
  assert.ok(parsed.launchSession);
  assert.deepEqual(providerSessionFromMetadata(parsed), mapping);
});

test('stripProviderSessionFromMetadata drops only the Latch mapping', () => {
  const mapping = {
    provider: 'latch' as const,
    providerSessionId: 'ses_gone',
    sessionName: 'mission-session',
    executionTargetId: 'target-1',
    agentSessionId: null,
    createdAt: '2026-08-12T14:00:00.000Z',
    lastObservedState: 'running'
  };
  const merged = mergeProviderSessionIntoMetadata({
    metadataJson: JSON.stringify({ launchSession: { version: 1 } }),
    providerSession: mapping
  });
  const stripped = JSON.parse(stripProviderSessionFromMetadata({ metadataJson: merged })) as Record<
    string,
    unknown
  >;
  assert.deepEqual(stripped.launchSession, { version: 1 });
  assert.equal('providerSession' in stripped, false);
  assert.equal(providerSessionFromMetadata(stripped), null);
});

test('shouldUseLatchProvider requires both latch kind and selectable discovery', () => {
  assert.equal(shouldUseLatchProvider({ providerKind: 'latch', latchSelectable: true }), true);
  assert.equal(shouldUseLatchProvider({ providerKind: 'latch', latchSelectable: false }), false);
  assert.equal(shouldUseLatchProvider({ providerKind: 'direct', latchSelectable: true }), false);
  assert.equal(shouldUseLatchProvider({ providerKind: null, latchSelectable: true }), false);
});

test('latchViewerFlagForKind only maps supported Latch viewers', () => {
  assert.equal(latchViewerFlagForKind('iterm'), 'iterm');
  assert.equal(latchViewerFlagForKind('iterm2'), 'iterm');
  assert.equal(latchViewerFlagForKind('terminal'), null);
  assert.equal(latchViewerFlagForKind('inline'), null);
  assert.equal(latchViewerFlagForKind('custom'), null);
});

test('latchAttachCommand is the recovery path when open fails', () => {
  assert.equal(latchAttachCommand({ providerSessionId: 'ses_01J' }), 'latch attach ses_01J');
  assert.equal(
    latchAttachCommand({ executable: '/opt/latch', providerSessionId: 'ses_01J' }),
    '/opt/latch attach ses_01J'
  );
});

test('compareLatchProductVersions orders dotted-numeric Latch versions', () => {
  assert.ok(compareLatchProductVersions('0.2608140931.0', '0.2608140801.0') > 0);
  assert.ok(compareLatchProductVersions('0.2608140801.0', '0.2608140931.0') < 0);
  assert.equal(compareLatchProductVersions('0.2608140931.0', '0.2608140931.0'), 0);
  // A short version is not silently "greater"; missing segments read as 0.
  assert.ok(compareLatchProductVersions('0.2608140931', '0.2608140931.0') === 0);
});

test('latchSupportsOpenAs gates the flag on the build that introduced it', () => {
  assert.equal(latchSupportsOpenAs(LATCH_OPEN_AS_MIN_PRODUCT_VERSION), true);
  assert.equal(latchSupportsOpenAs('0.2608150000.0'), true);
  assert.equal(latchSupportsOpenAs('0.2608140801.0'), false);
  // Unknown / unreadable versions must answer false: omitting `--as` opens a
  // window, which is what an older Latch would have done anyway.
  assert.equal(latchSupportsOpenAs(null), false);
  assert.equal(latchSupportsOpenAs(''), false);
  assert.equal(latchSupportsOpenAs('not-a-version'), false);
});

test('buildLatchOpenArgs sends --as only when the CLI understands it', () => {
  assert.deepEqual(
    buildLatchOpenArgs({
      providerSessionId: 'ses_01J',
      viewer: 'iterm',
      openAs: 'tab',
      productVersion: LATCH_OPEN_AS_MIN_PRODUCT_VERSION
    }),
    ['open', 'ses_01J', '--with', 'iterm', '--as', 'tab', '--json']
  );
  assert.deepEqual(
    buildLatchOpenArgs({
      providerSessionId: 'ses_01J',
      viewer: 'iterm',
      openAs: 'tab',
      productVersion: '0.2608140801.0'
    }),
    ['open', 'ses_01J', '--with', 'iterm', '--json']
  );
  assert.deepEqual(buildLatchOpenArgs({ providerSessionId: 'ses_01J', viewer: 'iterm' }), [
    'open',
    'ses_01J',
    '--with',
    'iterm',
    '--json'
  ]);
  // An unrecognized shape resolves to `window` rather than reaching the CLI.
  assert.deepEqual(
    buildLatchOpenArgs({
      providerSessionId: 'ses_01J',
      viewer: 'iterm',
      openAs: 'chord',
      productVersion: LATCH_OPEN_AS_MIN_PRODUCT_VERSION
    }),
    ['open', 'ses_01J', '--with', 'iterm', '--as', 'window', '--json']
  );
});

test('buildLatchOpenArgs sends the focus flag only when the CLI understands it', () => {
  assert.equal(latchSupportsOpenBackground(LATCH_OPEN_BACKGROUND_MIN_PRODUCT_VERSION), true);
  assert.equal(latchSupportsOpenBackground(LATCH_OPEN_AS_MIN_PRODUCT_VERSION), false);
  assert.equal(latchSupportsOpenBackground(null), false);

  assert.deepEqual(
    buildLatchOpenArgs({
      providerSessionId: 'ses_01J',
      viewer: 'iterm',
      openAs: 'tab',
      background: true,
      productVersion: LATCH_OPEN_BACKGROUND_MIN_PRODUCT_VERSION
    }),
    ['open', 'ses_01J', '--with', 'iterm', '--as', 'tab', '--background', '--json']
  );
  // Foreground is stated too, so Latch's own `open.background` cannot override
  // the setting the user sees in Overlord.
  assert.deepEqual(
    buildLatchOpenArgs({
      providerSessionId: 'ses_01J',
      viewer: 'iterm',
      background: false,
      productVersion: LATCH_OPEN_BACKGROUND_MIN_PRODUCT_VERSION
    }),
    ['open', 'ses_01J', '--with', 'iterm', '--foreground', '--json']
  );
  // clap rejects unknown flags: an older Latch keeps the pre-existing argv.
  assert.deepEqual(
    buildLatchOpenArgs({
      providerSessionId: 'ses_01J',
      viewer: 'iterm',
      openAs: 'tab',
      background: true,
      productVersion: LATCH_OPEN_AS_MIN_PRODUCT_VERSION
    }),
    ['open', 'ses_01J', '--with', 'iterm', '--as', 'tab', '--json']
  );
});
