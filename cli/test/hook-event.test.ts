import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { BackendClient } from '../src/backend-client.ts';
import { writeNativeSessionIndex } from '../src/hook-binding.ts';
import { runNativeHookEvent } from '../src/hook-event.ts';
import { resolveNativeSessionId } from '../src/native-session.ts';
import { writeCachedSessionKey } from '../src/session-key.ts';

const missionId = 'coo:1';
const objectiveId = 'coo:1.abcd';
const launchEnv = { OVERLORD_MISSION_ID: missionId, OVERLORD_OBJECTIVE_ID: objectiveId };

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'hook-event-'));
  const workingDirectory = path.join(root, 'checkout');
  const dataDir = path.join(root, 'data');
  mkdirSync(workingDirectory);
  const previous = process.env.OVLD_HOME;
  process.env.OVLD_HOME = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const requests: unknown[] = [];
  const backend = {
    post: async <T>(request: Parameters<BackendClient['post']>[0]): Promise<T> => {
      requests.push(request.body);
      return {
        eventId: 'event-1',
        deliveryStatus: { needed: true, reason: 'Finish delivery.' }
      } as T;
    }
  };
  return { backend, dataDir, requests, workingDirectory };
}

test('Codex indexes the launch prompt without recording it and keeps native turn identity', async t => {
  const { backend, dataDir, requests, workingDirectory } = setup(t);
  const run = (turn: Record<string, unknown>, env = launchEnv) =>
    runNativeHookEvent({
      backend,
      workingDirectory,
      agent: 'codex',
      hookTypeFlag: 'UserPromptSubmit',
      env,
      payloadRaw: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'codex-root',
        cwd: workingDirectory,
        prompt: ' Follow up ',
        ...turn
      })
    });

  assert.equal((await run({ turn_number: 0 })).skipped, 'initial_prompt');
  assert.equal((await run({})).skipped, 'initial_prompt');
  assert.deepEqual(requests, []);
  const key = createHash('sha256')
    .update(`${workingDirectory}\0${missionId}\0codex\0${objectiveId}`)
    .digest('hex');
  assert.ok(existsSync(path.join(dataDir, 'native-sessions', key)));
  assert.equal(
    resolveNativeSessionId({ agent: 'codex', missionId, objectiveId, workingDirectory, env: {} }),
    'codex-root'
  );
  assert.equal((await run({ turn_number: 2, turn_id: 'turn-2' })).recorded, true);
  assert.equal((await run({ turn_id: 'turn-3' })).recorded, true);
  assert.equal((await run({ turn_id: 'turn-3' })).recorded, true);
  assert.deepEqual(
    requests,
    ['2', 'turn-3', 'turn-3'].map(turn => ({
      args: [],
      positional: [],
      flags: {
        '--hook-type': 'UserPromptSubmit',
        '--mission-id': missionId,
        '--external-session-id': 'codex-root',
        '--turn-index': turn
      },
      fileInputs: { '--prompt-file': 'Follow up' },
      externalSessionId: 'codex-root'
    }))
  );
});

test('Cursor records every submission and resumes the legacy per-conversation sequence', async t => {
  const { backend, dataDir, requests, workingDirectory } = setup(t);
  const run = (conversationId: string, env: NodeJS.ProcessEnv = launchEnv) =>
    runNativeHookEvent({
      backend,
      workingDirectory,
      agent: 'cursor',
      hookTypeFlag: 'UserPromptSubmit',
      env,
      payloadRaw: JSON.stringify({
        event: 'beforeSubmitPrompt',
        conversation_id: conversationId,
        message: ' Same prompt '
      })
    });

  const legacyDir = path.join(dataDir, 'cursor-user-prompt-hook');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(path.join(legacyDir, createHash('sha256').update('legacy').digest('hex')), '7');

  assert.equal((await run('legacy', {})).skipped, 'unbound');
  assert.equal(existsSync(path.join(dataDir, 'native-sessions')), false);
  assert.deepEqual((await run('legacy')).hookOutput, {});
  assert.deepEqual((await run('legacy')).hookOutput, {});
  assert.deepEqual((await run('new')).hookOutput, {});
  assert.deepEqual(
    requests.map(request => (request as { flags: Record<string, string> }).flags['--turn-index']),
    ['8', '9', '0']
  );
  assert.equal(
    resolveNativeSessionId({ agent: 'cursor', missionId, objectiveId, workingDirectory }),
    'new'
  );
});

test('Cursor Stop uses its native binding and answers only once for a protocol session', async t => {
  const { backend, requests, workingDirectory } = setup(t);
  const run = (loopCount: number) =>
    runNativeHookEvent({
      backend,
      workingDirectory,
      agent: 'cursor',
      hookTypeFlag: 'Stop',
      env: {},
      payloadRaw: JSON.stringify({
        hook_event_name: 'stop',
        conversation_id: 'indexed-cursor',
        loop_count: loopCount
      })
    });

  assert.equal((await run(0)).skipped, 'unbound');
  writeNativeSessionIndex({
    agent: 'cursor',
    nativeSessionId: 'indexed-cursor',
    missionId,
    objectiveId,
    workingDirectory
  });
  assert.equal((await run(0)).skipped, 'no_session_key');
  writeCachedSessionKey({ missionId, objectiveId, workingDirectory, sessionKey: 'key-1' });
  assert.equal((await run(1)).skipped, 'stop_hook_active');
  assert.deepEqual(requests, []);
  assert.deepEqual((await run(0)).hookOutput, {
    followup_message:
      '[Overlord] Finish delivery. Complete the required verification and deliver the attached mission now.'
  });
  assert.equal((await run(0)).skipped, 'already_reminded');
  assert.deepEqual(requests, [
    {
      args: [],
      positional: [],
      flags: {
        '--hook-type': 'Stop',
        '--mission-id': missionId,
        '--session-key': 'key-1',
        '--external-session-id': 'indexed-cursor'
      },
      fileInputs: {},
      externalSessionId: 'indexed-cursor'
    }
  ]);
});
