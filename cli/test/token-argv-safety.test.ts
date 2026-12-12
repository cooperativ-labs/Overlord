import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  findSecretInArgv,
  partitionSecretEnv,
  spawnSyncWithoutSecrets
} from '../src/argv-secrets.ts';
import { buildLaunchPlan } from '../src/launch.ts';
import type { CliRuntime } from '../src/runtime.ts';

/**
 * E5 (coo:1318.m1fw): the Overlord user token never reaches a spawned process's argv.
 * These tests use a recognisable fake token and assert it is absent from every argv the CLI
 * builds or spawns, while still reaching the child through its environment or stdin.
 */

const FAKE_TOKEN = 'out_E5fakeTok_0123456789abcdefghijklmnop';

const SECRET_ENV = {
  OVERLORD_USER_TOKEN: FAKE_TOKEN,
  OVLD_USER_TOKEN: FAKE_TOKEN,
  USER_TOKEN: FAKE_TOKEN,
  CLAUDE_PLUGIN_OPTION_USER_TOKEN: FAKE_TOKEN
};

function withEnv<T>(overrides: Record<string, string | undefined>, run: () => T): T {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// ---- argv guard -------------------------------------------------------------

test('findSecretInArgv flags a known env token and any out_ token, and nothing else', () => {
  const env = { OVERLORD_USER_TOKEN: 'sekret-value-1234' };
  assert.equal(findSecretInArgv(['mcp', 'add', 'x'], { env }), -1);
  assert.equal(findSecretInArgv(['--header', 'Bearer sekret-value-1234'], { env }), 1);
  assert.equal(findSecretInArgv(['--token', FAKE_TOKEN], { env: {} }), 1);
  assert.equal(findSecretInArgv(['a', 'b'], { env: {}, extraSecrets: ['short'] }), -1);
});

test('spawnSyncWithoutSecrets refuses before spawning and never echoes the token', () => {
  withEnv({ OVERLORD_USER_TOKEN: FAKE_TOKEN }, () => {
    assert.throws(
      () =>
        spawnSyncWithoutSecrets(
          'definitely-not-a-binary-e5',
          ['--header', `Bearer ${FAKE_TOKEN}`],
          {
            encoding: 'utf8'
          }
        ),
      (error: Error) => {
        assert.match(error.message, /argument 3 contains an Overlord credential/);
        assert.ok(!error.message.includes(FAKE_TOKEN));
        return true;
      }
    );
  });
});

test('spawnSyncWithoutSecrets also checks a token present only in the child env', () => {
  assert.throws(() =>
    spawnSyncWithoutSecrets('echo', ['child-only-secret-xyz'], {
      encoding: 'utf8',
      env: { OVLD_USER_TOKEN: 'child-only-secret-xyz' }
    })
  );
});

test('partitionSecretEnv keeps secret-looking keys and token values out of the argv-safe half', () => {
  const { argvSafe, secret } = partitionSecretEnv({
    MISSION_ID: 'coo:1',
    OVERLORD_USER_TOKEN: FAKE_TOKEN,
    GITHUB_PAT_SECRET: 'x',
    INNOCENT_NAME: FAKE_TOKEN,
    PATH_LIKE: '/usr/bin'
  });
  assert.deepEqual(Object.keys(argvSafe).sort(), ['MISSION_ID', 'PATH_LIKE']);
  assert.deepEqual(Object.keys(secret).sort(), [
    'GITHUB_PAT_SECRET',
    'INNOCENT_NAME',
    'OVERLORD_USER_TOKEN'
  ]);
});

// ---- ovld agent-setup, every agent -------------------------------------------

/**
 * Put recording `claude` and `codex` stand-ins first on PATH. Each appends its argv (as a
 * JSON line) to `argv.log`, so the test sees exactly what setup spawned.
 */
function installRecordingBinaries(dir: string): { binDir: string; logPath: string } {
  const binDir = path.join(dir, 'bin');
  const logPath = path.join(dir, 'argv.log');
  mkdirSync(binDir, { recursive: true });
  for (const name of ['claude', 'codex']) {
    const target = path.join(binDir, name);
    writeFileSync(
      target,
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + '\\n');`,
        "if (process.argv[2] === '--version') console.log('0.171.0');",
        ''
      ].join('\n')
    );
    chmodSync(target, 0o755);
  }
  return { binDir, logPath };
}

function filesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('ovld agent-setup never puts the user token on argv or in a written file, for every agent', async () => {
  const { listAvailableConnectors, setupConnector } = await import('../dist/connectors.js');
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'ovld-e5-setup-'));
  try {
    const { binDir, logPath } = installRecordingBinaries(scratch);
    const agents = listAvailableConnectors() as string[];
    for (const agent of ['claude', 'codex', 'cursor', 'antigravity', 'pi']) {
      assert.ok(agents.includes(agent), `connector ${agent} is available`);
    }

    withEnv({ ...SECRET_ENV, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` }, () => {
      for (const agentKey of agents) {
        const home = path.join(scratch, `home-${agentKey}`);
        mkdirSync(home, { recursive: true });
        setupConnector({ agentKey, home });
        for (const file of filesUnder(home)) {
          assert.ok(
            !readFileSync(file).includes(FAKE_TOKEN),
            `${agentKey} setup wrote the token into ${path.relative(home, file)}`
          );
        }
      }
    });

    const spawned = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as string[]);
    // Setup really did drive both CLIs, so the assertion below is not vacuous.
    assert.ok(spawned.some(argv => argv[0] === 'claude' && argv[1] === 'plugin'));
    assert.ok(spawned.some(argv => argv[0] === 'codex' && argv[1] === 'plugin'));
    for (const argv of spawned) {
      assert.ok(!argv.some(arg => arg.includes(FAKE_TOKEN)), `token on argv: ${argv.join(' ')}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---- launch -----------------------------------------------------------------

function launchRuntime(): CliRuntime {
  return {
    backend: {
      baseUrl: 'http://127.0.0.1:4310',
      health: async () => ({ ok: true }),
      get: async <T>(requestPath: string): Promise<T> => {
        if (/^\/api\/missions\/[^/]+$/.test(requestPath)) {
          return {
            id: 'mission-uuid',
            displayId: 'coo:11',
            title: 'E5',
            objectives: [
              {
                id: 'objective-uuid',
                state: 'executing',
                instructionText: 'Ship it',
                displayId: 'coo:11.k7xm',
                displayKey: 'k7xm',
                title: 'Ship it'
              }
            ]
          } as T;
        }
        throw new Error(`Unexpected GET ${requestPath}`);
      },
      post: async () => {
        throw new Error('Unexpected POST');
      },
      patch: async () => {
        throw new Error('Unexpected PATCH');
      },
      delete: async () => {
        throw new Error('Unexpected DELETE');
      }
    }
  };
}

test('launch keeps a project token out of every argv and writes the launch script owner-only', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-e5-launch-'));
  try {
    for (const agent of ['claude', 'codex', 'pi', 'cursor']) {
      const plan = await buildLaunchPlan({
        runtime: launchRuntime(),
        options: {
          agent,
          missionId: 'coo:11',
          workingDirectory,
          terminalLauncher: 'Terminal',
          launchEnvVars: { OVERLORD_USER_TOKEN: FAKE_TOKEN, PLAIN_VALUE: 'visible' },
          executionRequestId: `request-${agent}`
        }
      });

      // The agent still receives the token, through its environment.
      assert.equal(plan.env.OVERLORD_USER_TOKEN, FAKE_TOKEN);

      // Every argv the launch can spawn: the agent itself, the terminal-open, and the
      // `$SHELL -ilc S` Latch command (inline and in the Latch manifest).
      const argvs = [
        [plan.command, ...plan.args],
        [plan.execution.command, ...plan.execution.args],
        ['/bin/zsh', '-ilc', plan.latchCommandString]
      ];
      for (const argv of argvs) {
        assert.ok(!argv.some(arg => arg.includes(FAKE_TOKEN)), `${agent}: ${argv.join(' ')}`);
      }
      assert.ok(plan.latchCommandString.includes(`export PLAIN_VALUE='visible'`));

      // A new terminal window inherits no env, so the script must carry the token: owner-only.
      const scriptPath = path.join(
        workingDirectory,
        '.overlord',
        'tmp',
        `launch-coo-11-request-${agent}.sh`
      );
      assert.ok(readFileSync(scriptPath, 'utf8').includes(FAKE_TOKEN));
      assert.equal(statSync(scriptPath).mode & 0o077, 0, 'launch script is owner-only');
    }
  } finally {
    rmSync(workingDirectory, { recursive: true, force: true });
  }
});
