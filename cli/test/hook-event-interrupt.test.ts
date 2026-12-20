import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { BackendClient } from '../src/backend-client.ts';
import { runNativeHookEvent } from '../src/hook-event.ts';
import { writeCachedSessionKey } from '../src/session-key.ts';

const missionId = 'coo:1';
const objectiveId = 'coo:1.abcd';
const launchEnv = { OVERLORD_MISSION_ID: missionId, OVERLORD_OBJECTIVE_ID: objectiveId };

/** escInterrupt is a live Claude Code 2.1.353 observation (Esc in the terminal). */
const fixture = (
  JSON.parse(
    readFileSync(
      new URL('../../connectors/adapters/claude/fixtures/interrupt-esc.json', import.meta.url),
      'utf8'
    )
  ) as {
    payload: {
      escInterrupt: Record<string, unknown>;
      pluginAbort: Record<string, unknown>;
    };
  }
).payload;

function setup(t: TestContext, { withKey = true } = {}) {
  const root = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'hook-interrupt-'));
  const workingDirectory = path.join(root, 'checkout');
  mkdirSync(workingDirectory);
  const previous = process.env.OVLD_HOME;
  process.env.OVLD_HOME = path.join(root, 'data');
  t.after(() => {
    if (previous === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  if (withKey)
    writeCachedSessionKey({ missionId, objectiveId, workingDirectory, sessionKey: 'key-1' });
  const requests: Array<{ flags: Record<string, string> }> = [];
  let fail = false;
  const backend = {
    post: async <T>(request: Parameters<BackendClient['post']>[0]): Promise<T> => {
      if (fail) throw new Error('backend down');
      requests.push(request.body as { flags: Record<string, string> });
      return {
        eventId: 'event-1',
        objectiveId: 'objective-1',
        sessionId: 'session-1',
        interruption: { by: 'person', source: 'user', reason: 'stop', via: 'terminal' },
        coordinatorNotified: true
      } as T;
    }
  };
  const run = (payload: Record<string, unknown>, agent = 'claude') =>
    runNativeHookEvent({
      backend,
      workingDirectory,
      agent,
      hookTypeFlag: 'Interrupt',
      env: launchEnv,
      payloadRaw: JSON.stringify({ ...payload, cwd: workingDirectory })
    });
  return { requests, run, setFail: () => (fail = true) };
}

test('live Esc payload posts who interrupted, keyed by prompt_id, and answers {}', async t => {
  const { requests, run } = setup(t);
  const result = await run(fixture.escInterrupt);
  assert.equal(result.hookType, 'Interrupt');
  assert.equal(result.recorded, true);
  assert.equal(result.coordinatorNotified, true);
  assert.equal(result.interruption?.by, 'person');
  assert.deepEqual(result.hookOutput, {});
  assert.equal(requests.length, 1);
  const flags = requests[0]!.flags;
  assert.equal(flags['--hook-type'], 'Interrupt');
  assert.equal(flags['--session-key'], 'key-1');
  assert.equal(flags['--turn-index'], fixture.escInterrupt.prompt_id);
  assert.equal(flags['--interrupt-source'], 'user');
  assert.equal(flags['--interrupt-reason'], 'stop');
  assert.equal(flags['--interrupt-via'], 'terminal');
  assert.equal(flags['--external-session-id'], fixture.escInterrupt.session_id);
});

test('a plugin stop sends no via', async t => {
  const { requests, run } = setup(t);
  await run(fixture.pluginAbort);
  assert.equal(requests[0]!.flags['--interrupt-source'], 'system');
  assert.equal('--interrupt-via' in requests[0]!.flags, false);
});

test('no session key, another harness, or a backend failure records nothing and answers {}', async t => {
  const unkeyed = setup(t, { withKey: false });
  const skipped = await unkeyed.run(fixture.escInterrupt);
  assert.equal(skipped.skipped, 'no_session_key');
  assert.deepEqual(unkeyed.requests, []);

  const keyed = setup(t);
  const codex = await keyed.run({ ...fixture.escInterrupt, hook_event_name: 'Interrupt' }, 'codex');
  assert.equal(codex.skipped, 'unsupported_event');
  assert.deepEqual(keyed.requests, []);

  keyed.setFail();
  const down = await keyed.run(fixture.escInterrupt);
  assert.equal(down.skipped, 'backend_error');
  assert.deepEqual(down.hookOutput, {});
});
