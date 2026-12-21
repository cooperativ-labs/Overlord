import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runManagementCommand } from '../src/commands.ts';
import { runProtocolCommand } from '../src/commands/protocol.ts';
import type { CliRuntime } from '../src/runtime.ts';
import { coordinatorCache } from '../src/session-key.ts';

/** The coordinator a keyless launch returns (ADR 0186): cached, not printed. */

const url = 'http://example.test';
const key = 'coord_' + 'x'.repeat(43);

async function launch(env: Record<string, string>): Promise<string> {
  process.env.OVLD_HOME = mkdtempSync(path.join(os.tmpdir(), 'ovld-launch-coordinator-'));
  const unexpected = async () => {
    throw new Error('unexpected request');
  };
  const runtime = {
    backend: {
      baseUrl: url,
      health: async () => ({ ok: true }),
      get: unexpected,
      post: async ({ body }) => {
        const { flags, launchChannel } = body as {
          flags: Record<string, string>;
          launchChannel?: string;
        };
        assert.equal(launchChannel, env.OVERLORD_RETURN_COORDINATOR_KEY ? 'mcp' : undefined);
        assert.equal(flags['--session-key'], 'origin-key');
        assert.equal(flags['--notifications-json'], '{"completion":false}');
        return {
          missionId: 'mission-uuid',
          results: [],
          pausedQueueIds: [],
          orchestrationId: 'orch-1',
          coordinatorKey: key,
          coordinatorNotice: 'server text'
        } as never;
      },
      patch: unexpected,
      delete: unexpected,
      postRaw: unexpected
    }
  } satisfies CliRuntime;
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  Object.assign(process.env, env);
  try {
    await runProtocolCommand({
      runtime,
      subcommand: 'launch-objectives',
      args: [
        '--session-key',
        'origin-key',
        '--notifications-json',
        '{"completion":false}',
        '--mission-id',
        'coo:1',
        '--objectives-json',
        '[{"objectiveId":"coo:1.abcd"}]'
      ],
      stdin: ''
    });
  } finally {
    process.stdout.write = original;
    for (const name of Object.keys(env)) delete process.env[name];
  }
  return chunks.join('');
}

test('a launch caches the coordinator key under both mission references and hides it', async () => {
  const output = await launch({});
  assert.ok(!output.includes('coord_'));
  assert.ok(!output.includes('origin-key'));
  assert.match(output, /orch-1/);
  assert.match(output, /--orchestration-id/);
  assert.equal(coordinatorCache(url, 'coo:1', 'orch-1').read(), key);
  assert.equal(coordinatorCache(url, 'mission-uuid', 'orch-1').read(), key);
});

test('the local MCP handoff receives the key instead', async () => {
  const output = await launch({ OVERLORD_RETURN_COORDINATOR_KEY: '1' });
  assert.ok(output.includes(key));
  assert.equal(coordinatorCache(url, 'coo:1', 'orch-1').read(), undefined);
});

test('ordinary CLI attach identifies the queued launch channel', async t => {
  const unexpected = async () => {
    throw new Error('unexpected request');
  };
  const runtime = {
    backend: {
      baseUrl: url,
      health: async () => ({ ok: true }),
      get: async <T>(path: string) => {
        assert.equal(path, '/api/missions/coo%3A1');
        return {
          displayId: 'coo:1',
          objectives: [{ id: 'objective-1', state: 'submitted', assignedAgent: 'codex' }]
        } as T;
      },
      post: async ({ path, body }) => {
        assert.equal(path, '/api/objectives/objective-1/launch');
        assert.deepEqual(body, {
          launchChannel: 'cli',
          agent: 'codex',
          model: undefined,
          reasoningEffort: undefined
        });
        return { id: 'request-1' } as never;
      },
      patch: unexpected,
      delete: unexpected,
      postRaw: unexpected
    }
  } as CliRuntime;
  const post = t.mock.method(runtime.backend, 'post');
  t.mock.method(console, 'log', () => {});
  await runManagementCommand({ runtime, command: 'attach', rest: ['coo:1'] });
  assert.equal(post.mock.callCount(), 1);
});
