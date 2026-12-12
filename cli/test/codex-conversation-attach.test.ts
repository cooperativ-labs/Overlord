import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  readCodexAttachReceipt,
  writeSessionState
} from '../src/agent-session/codex-app-server/state.ts';
import { runProtocolCommand } from '../src/commands/protocol.ts';
import type { CliRuntime } from '../src/runtime.ts';

test('attach receipts and repeated native attach keys stay isolated by Codex launch', async t => {
  const home = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'codex-attach-'));
  const previous = process.cwd();
  process.chdir(home);
  t.after(() => {
    process.chdir(previous);
    rmSync(home, { recursive: true, force: true });
  });
  const env = {
    HOME: home,
    OVLD_HOME: path.join(home, '.ovld'),
    OVERLORD_CONTROL_PLANE_SURFACE: 'codex-app-server',
    CODEX_SESSION_ID: '',
    CODEX_THREAD_ID: '',
    OVERLORD_EXECUTION_REQUEST_ID: '',
    OVERLORD_SESSION_CHANNEL_ID: '',
    OVERLORD_OBJECTIVE_ID: ''
  };
  for (const [key, value] of Object.entries(env)) {
    const previousValue = process.env[key];
    t.after(() => {
      if (previousValue === undefined) delete process.env[key];
      else process.env[key] = previousValue;
    });
    process.env[key] = value;
  }

  const missionId = 'coo:1';
  const objectiveId = 'coo:1.abcd';
  for (const id of ['a', 'b']) {
    writeSessionState({
      version: 1,
      channelId: id,
      rootThreadId: `root-${id}`,
      threadId: null,
      executionRequestId: `request-${id}`,
      missionId,
      objectiveId,
      cwd: home,
      socketPath: null,
      supervisorPid: process.pid,
      serverPid: null,
      codexVersion: null,
      trustEntryAdded: null,
      startedAt: id,
      updatedAt: id
    });
  }
  const requests: { flags: Record<string, string>; externalSessionId?: string }[] = [];
  const runtime = {
    backend: {
      baseUrl: 'http://example.test',
      post: async ({ path, body }: { path: string; body: unknown }) => {
        assert.equal(path, '/api/protocol/attach');
        const request = body as (typeof requests)[number];
        requests.push(request);
        const id = request.flags['--session-channel-id'] ?? 'ordinary';
        return {
          sessionKey: `fixture-${id}`,
          session: { id: `attached-${id}` },
          objective: { id: 'objective-uuid', displayId: objectiveId }
        };
      }
    }
  } as unknown as CliRuntime;
  const attach = async (id: string, root = id, objective = objectiveId): Promise<void> => {
    process.env.CODEX_SESSION_ID = `root-${root}`;
    process.env.CODEX_THREAD_ID = `root-${id}`;
    await runProtocolCommand({
      runtime,
      subcommand: 'attach',
      args: ['--mission-id', missionId, '--objective-id', objective, '--agent', 'codex']
    });
  };
  await attach('a');
  await attach('b');
  await attach('a');
  await attach('b', 'a');
  await attach('b', 'b', 'coo:1.other');
  assert.deepEqual(
    requests.map(({ flags, externalSessionId }) => [
      flags['--session-channel-id'],
      flags['--execution-request-id'],
      flags['--session-key'],
      externalSessionId
    ]),
    [
      ['a', 'request-a', undefined, 'root-a'],
      ['b', 'request-b', undefined, 'root-b'],
      ['a', 'request-a', 'fixture-a', 'root-a'],
      [undefined, undefined, undefined, undefined],
      [undefined, undefined, undefined, undefined]
    ]
  );
  assert.equal(readCodexAttachReceipt('a'), 'attached-a');
  assert.equal(readCodexAttachReceipt('b'), 'attached-b');
});
