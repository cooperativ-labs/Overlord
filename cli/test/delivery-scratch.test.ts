import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { type AddressInfo, createConnection, createServer as createSocketServer } from 'node:net';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { buildLaunchPlan } from '../src/launch.ts';
import { PROJECT_TMP_RETENTION_MS, pruneStaleProjectTmp } from '../src/project-tmp.ts';
import type { CliRuntime } from '../src/runtime.ts';

const exec = promisify(execFile);
const mission = { id: 'mission-1', displayId: 'coo:1', title: 'Scratch' };
const objective = { id: 'objective-1', displayId: 'coo:1.abcd', state: 'executing' };
const cliEntry = new URL('../src/index.ts', import.meta.url).href;
const tsxLoader = import.meta.resolve('tsx');

type Flags = Record<string, string>;
type Reply = { status?: number; body: Record<string, unknown> };
const session = (key: string) => ({
  mission,
  objective,
  sessionKey: key,
  session: { id: key.replace('sess_', 'session-') }
});
const accepted = (flags: Flags, replayed = false) => ({
  body: {
    deliveryId: 'delivery-1',
    eventId: 'event-1',
    operationId: flags['--operation-id'],
    replayed
  }
});

async function fixture(t: TestContext) {
  // Keep the fixture path short enough to bind a real Unix socket in launch scratch.
  const workingDirectory = mkdtempSync('/tmp/ovld-sc-');
  const protocol = {
    deliver: async (flags: Flags): Promise<Reply> => accepted(flags),
    resume: async (): Promise<Reply> => ({ body: session('sess_followup') })
  };
  const server = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const { flags } = raw ? (JSON.parse(raw) as { flags: Flags }) : { flags: {} };
      let result: Reply;
      switch (request.url) {
        case '/api/protocol/attach':
          result = { body: session(`sess_${flags['--execution-request-id']}`) };
          break;
        case '/api/protocol/deliver':
          result = await protocol.deliver(flags);
          break;
        case '/api/protocol/resume-follow-up':
          result = await protocol.resume();
          break;
        default:
          result = { body: {} };
      }
      response.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result.body));
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });
  t.after(() => {
    server.close();
    rmSync(workingDirectory, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = {
    PATH: process.env.PATH,
    HOME: workingDirectory,
    OVLD_HOME: path.join(workingDirectory, 'home'),
    TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
    OVERLORD_BACKEND_URL_DEV: backendUrl,
    OVERLORD_USER_TOKEN: 'test-token'
  };

  const cli = (args: string[], launchEnv: Record<string, string> = {}) =>
    exec(
      process.execPath,
      [
        '--import',
        tsxLoader,
        '--input-type=module',
        '--eval',
        `const { runCli } = await import(${JSON.stringify(cliEntry)});
         try { await runCli({ primaryCommand: 'ovld', argv: process.argv.slice(1) }); }
         catch (error) { console.error(error.message); process.exitCode = 1; }`,
        '--',
        ...args
      ],
      { cwd: workingDirectory, env: { ...env, ...launchEnv } }
    );
  const prune = async () => JSON.parse((await cli(['prune', '--json'])).stdout);

  async function launch(requestId: string) {
    const runtime = {
      backend: {
        baseUrl: backendUrl,
        get: async () => ({ ...mission, objectives: [objective] })
      }
    } as unknown as CliRuntime;
    const plan = await buildLaunchPlan({
      runtime,
      options: {
        agent: 'codex',
        missionId: mission.displayId,
        objectiveId: objective.displayId,
        executionRequestId: requestId,
        workingDirectory,
        dryRun: true
      }
    });
    const scratch = plan.env.OVERLORD_TMPDIR!;
    const run = (subcommand: string, ...args: string[]) =>
      cli(
        [
          'protocol',
          subcommand,
          '--mission-id',
          mission.displayId,
          '--objective-id',
          objective.displayId,
          ...args
        ],
        plan.env
      );
    await run('attach');
    return {
      plan,
      scratch,
      disposable: path.join(scratch, 'disposable'),
      run,
      deliver: (key = `sess_${requestId}`, ...args: string[]) =>
        run('deliver', '--summary', 'Done', '--session-key', key, ...args)
    };
  }

  return { workingDirectory, launch, prune, protocol, cli };
}

test('ordinary CLI pruning reclaims only the delivering launch and an open shell keeps its temp path', async t => {
  const { workingDirectory, launch, prune, cli } = await fixture(t);
  const first = await launch('first');
  const peer = await launch('peer');
  assert.notEqual(first.scratch, peer.scratch);
  const disposable = path.join(first.disposable, 'large-output');
  const runtimeFile = path.join(first.scratch, 'runtime-file');
  const peerFile = path.join(peer.disposable, 'peer-output');
  for (const file of [disposable, runtimeFile, peerFile]) writeFileSync(file, 'data');

  const socketPath = path.join(first.disposable, 'socket');
  const listener = createSocketServer(client => client.end());
  listener.listen(socketPath);
  t.after(() => listener.close());
  await once(listener, 'listening');

  const shell = spawn(
    '/bin/sh',
    ['-c', 'echo ready; read -r line && printf "%s" "$line" > "$TMPDIR/after-prune"'],
    {
      env: first.plan.env
    }
  );
  const shellClosed = once(shell, 'close');
  t.after(() => shell.kill());
  await once(shell.stdout, 'data');

  await first.deliver();
  pruneStaleProjectTmp({ workingDirectory });
  assert.ok(existsSync(disposable), 'automatic pruning still applies retention');
  const help = await cli(['prune', '--help']);
  assert.match(help.stdout, /--force removes protected paths/);
  assert.ok(existsSync(disposable), 'help does not run cleanup');
  const result = await prune();
  assert.equal(result.reclaimedSessionCount, 1);
  assert.equal(result.skippedCount, 2);
  assert.equal(result.deliveredCount, 1);
  assert.ok(!existsSync(disposable));
  assert.ok(existsSync(runtimeFile));
  assert.ok(existsSync(peerFile));
  const client = createConnection(socketPath);
  await once(client, 'connect');
  client.destroy();
  shell.stdin.end('continued\n');
  assert.deepEqual(await shellClosed, [0, null]);
  assert.ok(existsSync(path.join(first.scratch, 'after-prune')));
});

test('failed and unconfirmed deliveries keep scratch until the exact attempt is confirmed', async t => {
  const { workingDirectory, launch, protocol, prune } = await fixture(t);
  const agent = await launch('retry');
  const disposable = path.join(agent.disposable, 'output');
  writeFileSync(disposable, 'data');
  protocol.deliver = async () => ({ status: 409, body: { error: 'Delivery refused' } });
  await assert.rejects(agent.deliver(), /Delivery refused/);
  assert.equal((await prune()).deliveredCount, 0);

  let operationId: string | undefined;
  protocol.deliver = async flags => {
    operationId = flags['--operation-id'];
    return { status: 503, body: { error: 'Lost delivery response' } };
  };
  await assert.rejects(agent.deliver(), /Lost delivery response/);
  assert.equal((await prune()).deliveredCount, 0);
  assert.ok(existsSync(disposable));
  const newer = path.join(agent.disposable, 'after-request');
  writeFileSync(newer, 'data');

  protocol.deliver = async flags => {
    assert.ok(operationId);
    assert.equal(flags['--operation-id'], operationId);
    return accepted(flags, true);
  };
  await agent.deliver();
  pruneStaleProjectTmp({ workingDirectory, now: Date.now() + PROJECT_TMP_RETENTION_MS + 1_000 });
  assert.ok(!existsSync(disposable));
  assert.ok(existsSync(newer));
});

test('follow-up renews scratch protection before its response and rejects late and replayed delivery evidence', async t => {
  const { launch, protocol, prune } = await fixture(t);
  const agent = await launch('continuing');
  const delivered = path.join(agent.disposable, 'previous-work');
  writeFileSync(delivered, 'data');
  let oldOperationId: string | undefined;
  protocol.deliver = async flags => {
    oldOperationId = flags['--operation-id'];
    return accepted(flags);
  };
  await agent.deliver();

  const beforeResumeResponse = Promise.withResolvers<void>();
  const resumeEntered = Promise.withResolvers<void>();
  protocol.resume = async () => {
    resumeEntered.resolve();
    await beforeResumeResponse.promise;
    return { body: session('sess_followup') };
  };
  const resume = agent.run('resume-follow-up');
  try {
    await Promise.race([resumeEntered.promise, resume]);
    assert.equal((await prune()).deliveredCount, 0);
    assert.ok(existsSync(delivered));
  } finally {
    beforeResumeResponse.resolve();
  }
  await resume;

  const followup = path.join(agent.disposable, 'new-work');
  writeFileSync(followup, 'data');
  protocol.deliver = async flags => accepted(flags, true);
  await agent.deliver('sess_followup', '--operation-id', oldOperationId!);
  assert.equal((await prune()).deliveredCount, 0);
  assert.ok(existsSync(followup));

  const deliverEntered = Promise.withResolvers<void>();
  const beforeDeliverResponse = Promise.withResolvers<void>();
  protocol.deliver = async flags => {
    deliverEntered.resolve();
    await beforeDeliverResponse.promise;
    return accepted(flags);
  };
  const inFlight = agent.deliver('sess_followup', '--new-operation');
  try {
    await Promise.race([deliverEntered.promise, inFlight]);
    await agent.run(
      'update',
      '--begin-follow-up-work',
      '--session-key',
      'sess_followup',
      '--summary',
      'Continue'
    );
  } finally {
    beforeDeliverResponse.resolve();
  }
  await inFlight;
  assert.equal((await prune()).deliveredCount, 0);
  assert.ok(existsSync(followup));

  protocol.deliver = async flags => accepted(flags);
  await agent.deliver('sess_followup', '--new-operation');
  assert.equal((await prune()).reclaimedSessionCount, 1);
  assert.ok(!existsSync(followup));
});
