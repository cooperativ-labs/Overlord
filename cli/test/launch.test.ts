import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  buildLaunchPlan,
  interactiveLoginShellInvocation,
  isSpawnSyncTimedOut,
  spawnSyncOptionsForLaunch,
  terminalOpenTimeoutMessage,
  throwIfTerminalOpenTimedOut
} from '../src/launch.ts';
import type { CliRuntime } from '../src/runtime.ts';
import {
  TERMINAL_OPEN_SPAWN_KILL_SIGNAL,
  TERMINAL_OPEN_SPAWN_TIMEOUT_MS
} from '../src/terminal-launcher.ts';

function runtime({
  title = 'Prompt Capture',
  objectives = [
    {
      id: 'objective-uuid',
      state: 'executing',
      instructionText: 'Ship it',
      displayId: 'coo:11.k7xm',
      displayKey: 'k7xm',
      title: 'Ship it'
    }
  ]
}: {
  title?: string;
  objectives?: Array<Record<string, unknown>>;
} = {}): CliRuntime {
  return {
    backend: {
      baseUrl: 'http://127.0.0.1:4310',
      health: async () => ({ ok: true }),
      get: async <T>(requestPath: string): Promise<T> => {
        // Only the mission detail is read: events, artifacts and attachments
        // reach the agent through attach, so any other GET fails the test.
        if (/^\/api\/missions\/[^/]+$/.test(requestPath)) {
          return {
            id: 'mission-uuid',
            displayId: 'coo:11',
            title,
            objectives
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

test('launch prompt holds only what is needed to attach', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-minimal-'));
  const plan = await buildLaunchPlan({
    runtime: runtime({
      objectives: [
        {
          id: 'done-uuid',
          state: 'complete',
          instructionText: 'Earlier work',
          displayId: 'coo:11.a1b2'
        },
        {
          id: 'objective-uuid',
          state: 'executing',
          instructionText: 'Ship it',
          displayId: 'coo:11.k7xm',
          title: 'Ship it'
        }
      ]
    }),
    options: { agent: 'codex', missionId: 'coo:11', workingDirectory }
  });

  const context = readFileSync(plan.contextFile, 'utf8');
  assert.equal(
    context,
    [
      '# Overlord Mission: coo:11: Prompt Capture',
      '',
      'Mission ID: coo:11',
      'Objective ID: coo:11.k7xm',
      '',
      '## Instructions',
      'Do not load the Overlord skill. The attach response carries all instructions for this session.',
      'This is an execution session. After attaching, immediately execute the current objective. Do not wait for more instructions or ask for confirmation; only stop to ask a question when blocked.',
      '',
      'Run `ovld protocol attach --mission-id coo:11 --objective-id coo:11.k7xm` before making changes.',
      ''
    ].join('\n')
  );
  for (const removed of ['## Objectives', '## Attachments', '## Recent Activity', '## Artifacts']) {
    assert.ok(!context.includes(removed), removed);
  }
  assert.ok(!context.includes('Earlier work'));
});

test('shell-composed launches use the configured interactive login shell', () => {
  assert.deepEqual(interactiveLoginShellInvocation("agp 'codex'", '/bin/zsh'), {
    command: '/bin/zsh',
    args: ['-ilc', "agp 'codex'"]
  });
  assert.deepEqual(interactiveLoginShellInvocation("agp 'codex'", '  '), {
    command: '/bin/bash',
    args: ['-ilc', "agp 'codex'"]
  });
});

test('buildLaunchPlan exports mission context for terminal prompt hooks', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-env-'));
  const plan = await buildLaunchPlan({
    runtime: runtime(),
    options: {
      agent: 'codex',
      missionId: 'coo:11',
      workingDirectory,
      terminalLauncher: 'Terminal',
      executionRequestId: 'request-123'
    }
  });

  assert.equal(plan.env.MISSION_ID, 'coo:11');
  assert.equal(plan.env.OVERLORD_MISSION_ID, 'coo:11');
  assert.equal(plan.env.OVERLORD_BACKEND_URL, 'http://127.0.0.1:4310');
  assert.equal(plan.env.OVERLORD_EXECUTION_REQUEST_ID, 'request-123');
  assert.equal(plan.env.OVERLORD_OBJECTIVE_ID, 'coo:11.k7xm');
  assert.match(plan.prompt, /immediately execute the current objective/i);
  assert.match(plan.prompt, /Do not wait for more instructions/i);
  assert.ok(
    plan.prompt.includes(
      'Do not load the Overlord skill. The attach response carries all instructions for this session.'
    )
  );
  assert.ok(!plan.prompt.includes('Use the Overlord skill.'));

  const script = plan.execution.args[1] ?? '';
  const launchScriptPath = path.join(
    workingDirectory,
    '.overlord',
    'tmp',
    'launch-coo-11-request-123.sh'
  );
  assert.ok(script.includes(`/bin/bash '${launchScriptPath}'`));
  assert.ok(!script.includes(`export MISSION_ID='coo:11'`));

  const mode = statSync(launchScriptPath).mode & 0o777;
  assert.equal(mode, 0o700);
  const launchScript = readFileSync(launchScriptPath, 'utf8');
  assert.ok(launchScript.includes(`cd '${workingDirectory}'`));
  assert.ok(launchScript.includes(`export MISSION_ID='coo:11'`));
  assert.ok(launchScript.includes(`export OVERLORD_BACKEND_URL='http://127.0.0.1:4310'`));
  assert.ok(launchScript.includes(`'codex'`));
});

test('buildLaunchPlan never pins a blank objective slot', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-blank-'));
  const plan = await buildLaunchPlan({
    runtime: runtime({
      objectives: [
        { id: 'blank-uuid', state: 'draft', instructionText: '   ', displayId: 'coo:11.zz00' },
        { id: 'null-uuid', state: 'draft', instructionText: null, displayId: 'coo:11.zz01' },
        { id: 'next-uuid', state: 'draft', instructionText: 'Ship it', displayId: 'coo:11.k7xm' }
      ]
    }),
    options: {
      agent: 'codex',
      missionId: 'coo:11',
      workingDirectory,
      terminalLauncher: 'Terminal'
    }
  });

  // Blank slots exist only so the user can type a next objective; the launch
  // must attach to the next real objective, not to an empty slot.
  assert.match(plan.prompt, /--objective-id coo:11\.k7xm/);
  assert.ok(!plan.prompt.includes('zz00'));
  assert.ok(!plan.prompt.includes('zz01'));
});

test('buildLaunchPlan substitutes and exports launch env vars before pre-launch commands and the agent', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-envvars-'));
  const plan = await buildLaunchPlan({
    runtime: runtime(),
    options: {
      agent: 'codex',
      missionId: 'coo:11',
      workingDirectory,
      terminalLauncher: 'Terminal',
      launchEnvVars: {
        AGENT_POD_EXTRA_ALLOWED_PATHS: 'mission-{MISSION_ID}',
        STATIC_VALUE: 'plain'
      },
      preLaunchCommands: ['echo preparing'],
      executionRequestId: 'request-124'
    }
  });

  // Placeholders in env-var values resolve against the launch context and land in plan.env.
  assert.equal(plan.env.AGENT_POD_EXTRA_ALLOWED_PATHS, 'mission-coo:11');
  assert.equal(plan.env.STATIC_VALUE, 'plain');
  // Overlord's own launch env is preserved alongside user vars.
  assert.equal(plan.env.MISSION_ID, 'coo:11');

  const launchScriptPath = path.join(
    workingDirectory,
    '.overlord',
    'tmp',
    'launch-coo-11-request-124.sh'
  );
  const launchScript = readFileSync(launchScriptPath, 'utf8');
  assert.ok(launchScript.includes(`export AGENT_POD_EXTRA_ALLOWED_PATHS='mission-coo:11'`));
  assert.ok(launchScript.includes(`export STATIC_VALUE='plain'`));

  // Ordering: env exports run before the pre-launch commands, which run before the agent.
  const exportIdx = launchScript.indexOf('export AGENT_POD_EXTRA_ALLOWED_PATHS');
  const preLaunchIdx = launchScript.indexOf('echo preparing');
  const agentIdx = launchScript.indexOf(`'codex'`);
  assert.ok(exportIdx !== -1 && preLaunchIdx !== -1 && agentIdx !== -1);
  assert.ok(exportIdx < preLaunchIdx);
  assert.ok(preLaunchIdx < agentIdx);
});

test('buildLaunchPlan pins the Claude subagent caps and lets a project override them', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-subagents-'));
  const plan = await buildLaunchPlan({
    runtime: runtime(),
    options: { agent: 'claude', missionId: 'coo:11', workingDirectory }
  });

  // Pinned so the number this run used is a property of the launch rather than of whichever Claude
  // Code build happens to be installed. 20 is Overlord's own choice: Claude 2.1.349+ defaults to 64
  // (32 on low-memory hosts), so without the pin the effective cap would vary per machine.
  assert.equal(plan.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '20');
  assert.equal(plan.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '3');
  // The per-session spawn cap was removed in Claude 2.1.224, below the supported range, so the
  // launch no longer sets a variable that does nothing.
  assert.equal('CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION' in plan.env, false);

  // Harness defaults are the floor, not the ceiling: a project that sets its own wins.
  const overridden = await buildLaunchPlan({
    runtime: runtime(),
    options: {
      agent: 'claude',
      missionId: 'coo:11',
      workingDirectory,
      launchEnvVars: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '4' }
    }
  });
  assert.equal(overridden.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '4');
  assert.equal(overridden.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '3');

  // A project that wants more resource use than Overlord's default can raise the cap, and the
  // launch passes the raised value through unchanged.
  const raised = await buildLaunchPlan({
    runtime: runtime(),
    options: {
      agent: 'claude',
      missionId: 'coo:11',
      workingDirectory,
      launchEnvVars: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '64' }
    }
  });
  assert.equal(raised.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '64');

  // They are Claude-specific, not a global default leaking into every harness.
  const codex = await buildLaunchPlan({
    runtime: runtime(),
    options: { agent: 'codex', missionId: 'coo:11', workingDirectory }
  });
  assert.equal(codex.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, undefined);
});

test('buildLaunchPlan passes PI model and thinking separately with a context file input', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-pi-'));
  const plan = await buildLaunchPlan({
    runtime: runtime(),
    options: {
      agent: 'pi',
      missionId: 'coo:11',
      workingDirectory,
      model: 'zai/glm-5.2',
      thinking: 'high',
      flags: [{ name: '--approve' }]
    }
  });

  assert.equal(plan.command, 'pi');
  assert.deepEqual(plan.args, [
    '--model',
    'zai/glm-5.2',
    '--thinking',
    'high',
    '--approve',
    `@${plan.contextFile}`,
    'Attach to ovld mission coo:11 objective coo:11.k7xm, then immediately execute Ship it. Do not wait for more instructions.'
  ]);
  assert.ok(readFileSync(plan.contextFile, 'utf8').includes('# Overlord Mission: coo:11'));
});

test('buildLaunchPlan preserves the execution directive when context uses a file', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-long-context-'));
  const plan = await buildLaunchPlan({
    runtime: runtime({ title: 'A'.repeat(4_100) }),
    options: {
      agent: 'codex',
      missionId: 'coo:11',
      workingDirectory
    }
  });

  assert.match(plan.prompt, /context file/i);
  assert.match(plan.prompt, /immediately execute its current objective/i);
  assert.match(plan.prompt, /Do not wait for more instructions/i);
});

test('buildLaunchPlan names the mission id concretely and keeps the execution request id out of the prompt', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-ids-'));
  const executionRequestId = '431f0a7c-1f2a-4c5e-9a1b-2f0d7c4e6b81';
  const plan = await buildLaunchPlan({
    runtime: runtime(),
    options: {
      agent: 'codex',
      missionId: 'coo:11',
      workingDirectory,
      executionRequestId
    }
  });

  const context = readFileSync(plan.contextFile, 'utf8');
  // The execution request id is launch plumbing that reaches the agent through the
  // environment. Printing it in the prompt made it the only UUID an agent could see,
  // and agents passed it to `--mission-id` (coo:695).
  assert.ok(!context.includes(executionRequestId));
  assert.equal(plan.env.OVERLORD_EXECUTION_REQUEST_ID, executionRequestId);
  // The attach command must carry the real mission id, not a `<id>` placeholder.
  assert.ok(context.includes('Mission ID: coo:11'));
  assert.ok(context.includes('Objective ID: coo:11.k7xm'));
  assert.ok(
    context.includes('ovld protocol attach --mission-id coo:11 --objective-id coo:11.k7xm')
  );
  assert.ok(!context.includes('--mission-id <id>'));
  assert.ok(plan.contextFile.endsWith('objective-coo-11-k7xm.md'));
  assert.equal(plan.env.OVERLORD_OBJECTIVE_ID, 'coo:11.k7xm');
  assert.equal(plan.objectiveDisplayId, 'coo:11.k7xm');
  assert.equal(plan.objectiveTitle, 'Ship it');
});

test('terminal-open spawn options include a 45s SIGKILL timeout; inline does not', () => {
  const timed = spawnSyncOptionsForLaunch({
    cwd: '/tmp',
    env: process.env,
    timeoutMs: TERMINAL_OPEN_SPAWN_TIMEOUT_MS
  });
  assert.equal(timed.timeout, 45_000);
  assert.equal(timed.killSignal, TERMINAL_OPEN_SPAWN_KILL_SIGNAL);
  assert.equal(timed.stdio, 'inherit');

  const inline = spawnSyncOptionsForLaunch({ cwd: '/tmp', env: process.env });
  assert.equal(inline.timeout, undefined);
  assert.equal(inline.killSignal, undefined);
});

test('osascript timeout message names Apple Event failure and orphan-window risk', () => {
  const message = terminalOpenTimeoutMessage({ terminal: 'iTerm2', timeoutMs: 45_000 });
  assert.match(message, /osascript\/Apple Event timed out after 45s/);
  assert.match(message, /opening iTerm2/);
  assert.match(message, /execution request failed/);
  assert.match(message, /keep claiming/);
  assert.match(message, /orphan window/);
});

test('spawnSync ETIMEDOUT is detected as a terminal-open timeout', () => {
  const timedOut = new Error('spawnSync osascript ETIMEDOUT') as NodeJS.ErrnoException;
  timedOut.code = 'ETIMEDOUT';
  assert.equal(isSpawnSyncTimedOut({ error: timedOut }), true);
  const missing = new Error('spawnSync osascript ENOENT') as NodeJS.ErrnoException;
  missing.code = 'ENOENT';
  assert.equal(isSpawnSyncTimedOut({ error: missing }), false);
  assert.equal(isSpawnSyncTimedOut({}), false);
});

test('timed-out terminal-open throws so the request is failed, not launched', () => {
  const timedOut = new Error('spawnSync osascript ETIMEDOUT') as NodeJS.ErrnoException;
  timedOut.code = 'ETIMEDOUT';
  assert.throws(
    () =>
      throwIfTerminalOpenTimedOut({
        result: { error: timedOut },
        execution: {
          command: 'osascript',
          args: ['-e', 'tell application "iTerm"'],
          useShell: false,
          terminal: 'iTerm2',
          display: 'iTerm2 (window)'
        }
      }),
    /osascript\/Apple Event timed out after 45s[\s\S]*orphan window/
  );
  assert.doesNotThrow(() =>
    throwIfTerminalOpenTimedOut({
      result: { error: timedOut },
      execution: {
        command: 'claude',
        args: [],
        useShell: false,
        terminal: null,
        display: 'claude'
      }
    })
  );
  assert.doesNotThrow(() =>
    throwIfTerminalOpenTimedOut({
      result: {},
      execution: {
        command: 'osascript',
        args: [],
        useShell: false,
        terminal: 'Terminal',
        display: 'Terminal.app'
      }
    })
  );
});

test('terminal-open spawn timeout kills the wait instead of blocking', () => {
  const options = spawnSyncOptionsForLaunch({
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 150
  });
  const started = Date.now();
  const result = spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], options);
  const elapsedMs = Date.now() - started;
  assert.equal(isSpawnSyncTimedOut(result), true);
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(elapsedMs < 2_000, `timeout wait took ${elapsedMs}ms`);
});

const CLAUDE_LAUNCH_MESSAGE =
  'Attach to ovld mission coo:11 objective coo:11.k7xm, then immediately execute Ship it. Do not wait for more instructions.';

for (const flag of [
  { name: '--allowedTools', value: 'Read,Edit' },
  { name: '--tools', value: 'Read,Edit' },
  { name: '--add-dir', value: '/tmp' },
  { name: '--disallowedTools', value: 'WebFetch' }
]) {
  test(`Claude launch message stays a prompt when ${flag.name} is the last flag`, async () => {
    const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-claude-list-'));
    const plan = await buildLaunchPlan({
      runtime: runtime(),
      options: {
        agent: 'claude',
        missionId: 'coo:11',
        workingDirectory,
        model: 'opus',
        thinking: 'high',
        flags: [{ name: '--permission-mode', value: 'auto' }, flag]
      }
    });
    assert.equal(plan.command, 'claude');
    assert.deepEqual(plan.args, [
      '--append-system-prompt-file',
      plan.contextFile,
      '--model',
      'opus',
      '--effort',
      'high',
      '--permission-mode',
      'auto',
      flag.name,
      flag.value,
      '--',
      CLAUDE_LAUNCH_MESSAGE
    ]);
  });
}

test('a default Claude launch also ends options with -- before the message', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-claude-default-'));
  const plan = await buildLaunchPlan({
    runtime: runtime(),
    options: { agent: 'claude', missionId: 'coo:11', workingDirectory }
  });
  assert.deepEqual(plan.args, [
    '--append-system-prompt-file',
    plan.contextFile,
    '--',
    CLAUDE_LAUNCH_MESSAGE
  ]);
  assert.equal(plan.args.filter(arg => arg === '--').length, 1);
});

test('other agents keep their launch argv without --', async () => {
  const workingDirectory = mkdtempSync(path.join('/tmp', 'ovld-launch-other-'));
  const plan = await buildLaunchPlan({
    runtime: runtime(),
    options: {
      agent: 'pi',
      missionId: 'coo:11',
      workingDirectory,
      flags: [{ name: '--approve' }]
    }
  });
  assert.equal(plan.args.includes('--'), false);
});
