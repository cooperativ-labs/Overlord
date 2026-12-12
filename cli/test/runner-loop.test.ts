import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { runManagementCommand } from '../src/commands.ts';
import { assertKnownFlags } from '../src/flag-registry.ts';
import { runRunnerLoop } from '../src/runner-loop.ts';
import { readRunnerServiceState, runnerServiceStatePath } from '../src/runner-service.ts';

/** The only error that ends the loop, so tests use it to stop one. */
const stop = () =>
  Object.assign(new Error('no_execution_target_registered'), {
    code: 'no_execution_target_registered'
  });

function useTemporaryHome(t: TestContext): void {
  const prior = process.env.OVLD_HOME;
  const priorPath = process.env.PATH;
  const home = mkdtempSync(path.join(os.tmpdir(), 'runner-loop-'));
  process.env.OVLD_HOME = home;
  // Keeps the runner's Codex models reporter from starting an installed `codex`.
  process.env.PATH = home;
  t.after(() => {
    if (prior === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = prior;
    process.env.PATH = priorPath;
    rmSync(home, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
}

/** Drive a real command through two idle polls and one failed poll, recording each wait. */
async function runCommand(t: TestContext, sub: 'start' | 'supervise', random: number) {
  const delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(Math, 'random', () => random);
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    // The Codex models reporter's query timeout is not a poll wait.
    if (ms === 15_000) return realSetTimeout(callback, ms);
    delays.push(ms);
    queueMicrotask(callback);
    return 0;
  });
  let claims = 0;
  const runtime = {
    backend: {
      async get() {
        return {};
      },
      async post(input: { path: string }) {
        if (input.path !== '/api/runner/claim') return {};
        claims += 1;
        if (claims === 1) return { request: null, longPoll: false };
        if (claims === 2) return { request: null, longPoll: true };
        if (claims === 3) throw new Error('backend unavailable');
        throw stop();
      }
    }
  };
  await assert.rejects(
    runManagementCommand({
      runtime: runtime as never,
      command: 'runner',
      rest: [sub]
    }),
    /will not register a target/
  );
  return delays;
}

for (const sub of ['start', 'supervise'] as const) {
  test(`runner ${sub} waits the jittered 5 s fallback and reconnects long polls directly`, async t => {
    useTemporaryHome(t);
    // Waits follow the idle and the failed poll, but not the long poll.
    assert.deepEqual(await runCommand(t, sub, 0), [4500, 4500]);
  });

  test(`runner ${sub} applies the upper jitter bound`, async t => {
    useTemporaryHome(t);
    assert.deepEqual(await runCommand(t, sub, 1), [5500, 5500]);
  });
}

test('runner start leaves the service state alone', async t => {
  useTemporaryHome(t);
  await runCommand(t, 'start', 0.5);
  assert.equal(existsSync(runnerServiceStatePath()), false);
});

test('each command announces itself without naming an interval', async t => {
  useTemporaryHome(t);
  const log = t.mock.method(console, 'log', () => {});
  await runCommand(t, 'start', 0.5);
  await runCommand(t, 'supervise', 0.5);
  assert.deepEqual(
    log.mock.calls.map(call => call.arguments[0]),
    [
      'Runner started. Polling for execution requests.',
      'Runner supervisor started. Polling for execution requests.'
    ]
  );
});

test('runner supervise persists the service state heartbeat', async t => {
  useTemporaryHome(t);
  await runCommand(t, 'supervise', 0.5);
  const state = readRunnerServiceState();
  assert.ok(state.lastHeartbeatAt);
  assert.equal(state.currentPollIntervalMs, 5000);
  assert.equal(state.lastError, 'backend unavailable');
});

test('the service-managed loop records claims and launches and clears resolved errors', async t => {
  useTemporaryHome(t);
  const polls = [
    () => Promise.reject(new Error('not logged in')),
    () => Promise.resolve({ launched: true, longPoll: true }),
    () => Promise.reject(stop())
  ];
  await assert.rejects(
    runRunnerLoop({
      serviceManaged: true,
      runOnce: () => polls.shift()!(),
      sleep: async () => {}
    })
  );
  const state = readRunnerServiceState();
  assert.equal(state.lastError, null);
  assert.ok(state.lastClaimedAt);
  assert.equal(state.lastLaunchedAt, state.lastClaimedAt);
});

test('the removed --poll-interval-ms flag is rejected', () => {
  assert.throws(
    () =>
      assertKnownFlags({
        command: 'runner',
        flags: new Map([['--poll-interval-ms', '1000']]),
        primaryCommand: 'ovld'
      }),
    /Unknown flag for `ovld runner`: --poll-interval-ms/
  );
});
