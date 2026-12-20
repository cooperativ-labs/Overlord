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

test('detectWaitHost tells headless, cloud, interactive and plain shells apart', async () => {
  const { detectWaitHost } = await import('../src/commands/inbox-wait.ts');
  assert.equal(detectWaitHost({}), 'other');
  assert.equal(
    detectWaitHost({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' }),
    'claude-interactive'
  );
  // `claude -p` on 2.1.353 reports CLAUDE_CODE_ENTRYPOINT=sdk-cli (observed live).
  assert.equal(
    detectWaitHost({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }),
    'claude-headless'
  );
  assert.equal(
    detectWaitHost({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }),
    'claude-headless'
  );
  // Claude Code on the web sets CLAUDE_CODE_REMOTE=true; it wins over the entrypoint.
  assert.equal(
    detectWaitHost({
      CLAUDECODE: '1',
      CLAUDE_CODE_REMOTE: 'true',
      CLAUDE_CODE_ENTRYPOINT: 'sdk-cli'
    }),
    'claude-cloud'
  );
  // Claude variables without CLAUDECODE (for example a terminal opened from Claude) are not a host.
  assert.equal(detectWaitHost({ CLAUDE_CODE_REMOTE: 'true' }), 'other');
});

test('waitHostAdvice warns only where the host would stop the wait first', async () => {
  const { waitHostAdvice } = await import('../src/commands/inbox-wait.ts');
  const headless = { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
  const cloud = { CLAUDECODE: '1', CLAUDE_CODE_REMOTE: 'true' };
  const interactive = { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' };

  // claude -p: 900 seconds outlasts the 10-minute default, so name the timeout that covers it.
  const h = waitHostAdvice(900, headless);
  assert.match(h ?? '', /claude -p stops a command after 600 seconds/);
  assert.match(h ?? '', /timeout of at least 960000 ms/);
  assert.match(h ?? '', /nothing reads its output/);
  assert.match(h ?? '', /acknowledged nothing: run inbox once without a wait/);
  assert.equal(waitHostAdvice(600, headless), undefined);

  // Claude cloud: up to 30 minutes is fine; longer gets the note.
  assert.equal(waitHostAdvice(900, cloud), undefined);
  assert.equal(waitHostAdvice(1800, cloud), undefined);
  const c = waitHostAdvice(3600, cloud);
  assert.match(c ?? '', /Claude cloud stops background commands after 1800 seconds/);
  assert.match(c ?? '', /--wait-for 1800 or less/);

  // Interactive (including Latch-hosted) sessions and plain terminals: no host limit, no note.
  assert.equal(waitHostAdvice(86_400, interactive), undefined);
  assert.equal(waitHostAdvice(86_400, {}), undefined);
});

test('inbox help distinguishes mail, timeout, error and host termination for each host', async () => {
  const { printProtocolHelp } = await import('../src/protocol-help.ts');
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(' '));
  try {
    printProtocolHelp({ primaryCommand: 'ovld', subcommand: 'inbox' });
  } finally {
    console.log = original;
  }
  const source = lines.join('\n');
  assert.match(source, /Exit 0 when mail arrived, 2 on timeout, 1 on error/);
  assert.match(
    source,
    /claude -p: run it as a background Bash command with a timeout at least as long as/
  );
  assert.match(source, /960000 ms for --wait-for 900/);
  assert.match(source, /Claude cloud: keep --wait-for at 1800 or less/);
  assert.match(
    source,
    /Interactive Claude Code, Latch-hosted sessions and terminals: no host limit/
  );
  assert.match(source, /means the host stopped the wait, not that no reply came/);
});
