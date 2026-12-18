import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseWaitFor, waitForInbox } from '../src/commands/inbox-wait.ts';

test('parseWaitFor accepts whole seconds from 1 to 86400', () => {
  assert.equal(parseWaitFor('900'), 900);
  assert.equal(parseWaitFor('15s'), 15);
  for (const value of ['0', '86401', '1.5', '-3', '5m', '', true])
    assert.throws(() => parseWaitFor(value), /--wait-for/);
});

test('waitForInbox loops bounded waits and stops on the first message', async () => {
  let clock = 0;
  const calls: Record<string, string | true>[] = [];
  const pages = [
    { messages: [], nextCursor: 'c1', outstandingCount: 0 },
    { messages: [], nextCursor: 'c2', outstandingCount: 0 },
    { messages: [{ messageId: 'm1' }], nextCursor: 'c3', outstandingCount: 1 }
  ];
  const outcome = await waitForInbox({
    seconds: 60,
    flags: { '--mission-id': 'm' },
    now: () => clock,
    post: async flags => {
      calls.push(flags);
      clock += Number(flags['--wait-ms']);
      return pages.shift();
    }
  });
  assert.equal(outcome.received, true);
  assert.deepEqual(
    calls.map(flags => [flags['--wait-ms'], flags['--cursor']]),
    [
      ['5000', undefined],
      ['5000', 'c1'],
      ['5000', 'c2']
    ]
  );
});

test('waitForInbox reports a timeout without acknowledging', async () => {
  let clock = 0;
  const waits: string[] = [];
  const outcome = await waitForInbox({
    seconds: 7,
    flags: { '--mission-id': 'm', '--cursor': 'start' },
    now: () => clock,
    post: async flags => {
      waits.push(String(flags['--wait-ms']));
      assert.equal(flags['--message-ids-json'], undefined);
      clock += Number(flags['--wait-ms']);
      return { messages: [], nextCursor: 'start', outstandingCount: 0 };
    }
  });
  assert.equal(outcome.received, false);
  assert.deepEqual(waits, ['5000', '2000']);
});

test('protocol inbox --wait-for polls with --wait-ms and exits 2 on timeout', async () => {
  const { mkdtempSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { runProtocolCommand } = await import('../src/commands/protocol.ts');
  process.env.OVLD_HOME = mkdtempSync(path.join(os.tmpdir(), 'ovld-inbox-wait-home-'));
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'ovld-inbox-wait-workspace-'));
  const bodies: { flags: Record<string, unknown> }[] = [];
  const unexpected = async () => {
    throw new Error('unexpected call');
  };
  const runtime = {
    backend: {
      baseUrl: 'http://example.test',
      health: async () => ({ ok: true }),
      get: unexpected,
      patch: unexpected,
      delete: unexpected,
      postRaw: unexpected,
      post: async ({ path: route, body }: { path: string; body: unknown }) => {
        assert.equal(route, '/api/protocol/inbox');
        bodies.push(body as { flags: Record<string, unknown> });
        return { messages: [], nextCursor: 'cursor', outstandingCount: 0 };
      }
    }
  } as never;
  const originalCwd = process.cwd();
  const originalLog = console.log;
  process.chdir(workspace);
  console.log = () => {};
  try {
    await runProtocolCommand({
      runtime,
      subcommand: 'inbox',
      args: ['--mission-id', 'coo:1', '--session-key', 'ovld_sess_x', '--wait-for', '1']
    });
    assert.equal(process.exitCode, 2);
    assert.ok(bodies.length >= 1);
    assert.equal(bodies[0]!.flags['--wait-for'], undefined);
    assert.equal(bodies[0]!.flags['--wait-ms'], '1000');
  } finally {
    process.exitCode = undefined;
    console.log = originalLog;
    process.chdir(originalCwd);
  }
});
