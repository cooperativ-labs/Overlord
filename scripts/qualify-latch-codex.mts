// Run with the branch CLI built, a matching Latch on PATH and a short private TMPDIR.
// node --import tsx scripts/qualify-latch-codex.mts /absolute/path/to/codex [...]
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { runCodexAppServerSidecar } from '../cli/dist/agent-session/codex-app-server/index.js';
import { readSessionState } from '../cli/dist/agent-session/codex-app-server/state.js';

import assert from 'node:assert/strict';

import { after, before, it } from 'node:test';

import { listenForTest, routerTestApp, type TestServer } from '../backend/http/test-app-fixture.ts';

const bins = process.argv.slice(2);
assert.ok(bins.length && bins.every(b => b.startsWith('/')), 'supply absolute Codex paths');
assert.ok(process.env.TMPDIR);
process.env.OVLD_HOME = mkdtempSync(process.env.TMPDIR + '/ov-');
process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-chars-min';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4319';

const { createIntegrationTestDb } = await import('../backend/test-helpers.ts');
const harness = await createIntegrationTestDb('overlord-control-plane-request-answer-');
const dbModule = await import('../backend/db.ts');
const client = dbModule.requireDatabaseClient();

const { createAgentRequestHumanRouter } = await import('../backend/agent-request-routes.ts');
const { mintControlPlaneLaunchChannel } =
  await import('../packages/core/service/agent-session/launch-channels.ts');
const { createProject } = await import('../packages/core/service/projects.ts');
const { protocolCreate } = await import('../packages/core/service/protocol.ts');
const { seedServiceOperator } = await import('../packages/core/service/test-helpers.ts');
const { createServiceContext } = await import('../packages/core/service/context.ts');

type Delivery = { mode: string; reason: string | null; stage?: string | null };
type RequestBody = {
  objectiveId: string;
  id: string;
  kind: string;
  status: string;
  revision: number;
  delivery: Delivery;
};

let server: TestServer;
let baseUrl = '';
let missionId = '';

const { createAgentSessionChannelRouter } =
  await import('../backend/agent-session-channel-routes.ts');
before(async () => {
  server = await listenForTest(
    routerTestApp(app => {
      app.use('/api/agent-session-channels/v1', createAgentSessionChannelRouter());
      app.use('/api/agent-requests', createAgentRequestHumanRouter());
    })
  );
  baseUrl = server.baseUrl;
  await seedServiceOperator({ db: client });
  await dbModule.setActiveWorkspace('local-workspace');
  const ctx = await createServiceContext({ db: client, source: 'protocol' });
  const project = await createProject({ ctx, name: 'Control plane', slug: 'control-plane' });

  const mission = await protocolCreate({
    ctx,
    projectId: project.id,
    objectives: bins.map(() => ({ instructions: 'Private Latch qualification' }))
  });
  missionId = mission.mission.id;

  objectiveIds = mission.objectives.map(objective => objective.id);
});

let objectiveIds: string[] = [];

after(async () => {
  await server.close();
  rmSync(harness.tempDir, { recursive: true, force: true });
});

async function memberCtx(workspaceUserId: string) {
  return await dbModule.buildWebappServiceContextForWorkspace(
    'local-workspace',
    client,
    workspaceUserId
  );
}

async function list(): Promise<RequestBody[]> {
  const response = await fetch(`${baseUrl}/api/agent-requests?missionId=${missionId}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return (JSON.parse(text) as { requests: RequestBody[] }).requests;
}

async function resolve(
  id: string,
  body: unknown
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await fetch(`${baseUrl}/api/agent-requests/${id}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

for (const [i, bin] of bins.entries())
  it('Latch control plane ' + bin, async () => {
    const home = mkdtempSync(process.env.TMPDIR + '/cx-');
    let turns = 0;
    let choiceOutputs = 0;
    const model = createServer((req, res) => {
      if (!req.url?.endsWith('/responses')) {
        res.writeHead(404).end();
        return;
      }
      turns++;
      const step = turns;
      let body = '';
      req.on('data', data => (body += data));
      req.on('end', () => {
        if (step === 3)
          choiceOutputs = JSON.parse(body).input.filter(
            (item: any) =>
              item.type === 'function_call_output' &&
              item.call_id === 'call_2' &&
              JSON.stringify(item.output).includes('Blue')
          ).length;
      });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const event = (type: string, data: any) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
      event('response.created', { response: { id: 'resp_' + turns } });
      // Hold the response open. The test stops only this isolated server mid-turn.
      if (turns === 3) return;
      if (turns === 2)
        event('response.output_item.done', {
          item: {
            type: 'function_call',
            name: 'request_user_input',
            call_id: 'call_2',
            arguments: JSON.stringify({
              questions: [
                {
                  id: 'choice',
                  header: 'Pick',
                  question: 'Which color?',
                  options: [
                    { label: 'Blue', description: 'Blue test' },
                    { label: 'Green', description: 'Green test' }
                  ]
                }
              ]
            })
          }
        });
      else if (turns === 1)
        event('response.output_item.done', {
          item: {
            type: 'function_call',
            name: 'exec_command',
            call_id: 'call_1',
            arguments: JSON.stringify({
              cmd: 'echo gate > proof.txt',
              sandbox_permissions: 'require_escalated',
              justification: 'Test temporary file'
            })
          }
        });
      else
        event('response.output_item.done', {
          item: {
            type: 'message',
            role: 'assistant',
            id: 'msg_' + turns,
            content: [{ type: 'output_text', text: 'Done' }]
          }
        });
      event('response.completed', {
        response: { id: 'resp_' + turns, status: 'completed', output: [] }
      });
      res.end();
    });
    await new Promise<void>(r => model.listen(0, '127.0.0.1', r));
    writeFileSync(
      home + '/config.toml',
      `model_provider="fixture"
[features]
default_mode_request_user_input=true
[model_providers.fixture]
name="Fixture"
wire_api="responses"
base_url="http://127.0.0.1:${(model.address() as any).port}/v1"
`
    );
    writeFileSync(home + '/prompt', 'Run the fixture.');
    const objectiveId = objectiveIds[i]!;
    const ctx = await memberCtx(harness.operatorWorkspaceUserId);
    const { channelId, token } = await mintControlPlaneLaunchChannel({
      ctx,
      objectiveId,
      adapterKey: 'codex-app-server'
    });
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      CODEX_HOME: home,
      TMPDIR: process.env.TMPDIR,
      OVERLORD_SESSION_CHANNEL_TOKEN: token,
      OVERLORD_SESSION_CHANNEL_ID: channelId,
      OVERLORD_CODEX_APP_SERVER: '1',
      OVERLORD_CODEX_HOST: 'latch',
      OVERLORD_BACKEND_URL: baseUrl
    };
    let done = false;
    const run = runCodexAppServerSidecar({
      env,
      home,
      cwd: home,
      codexBin: bin,
      model: 'gpt-5.4',
      effort: 'low',
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      promptFile: home + '/prompt'
    }).finally(() => (done = true));
    let answered = false,
      approved = false,
      crashed = false,
      host = 0;
    try {
      for (let n = 0; n < 100 && !done; n++) {
        await delay(200);
        const state = readSessionState(channelId, home);
        if (state?.serverPid) host = state.serverPid;
        const cards = (await list()).filter(c => c.objectiveId === objectiveId);
        const card = cards.find(c => c.status === 'open' && c.kind === 'permission');
        if (card && !approved) {
          assert.equal(card.delivery.mode, 'control_plane');
          const ans = await resolve(card.id, {
            resolution: { optionId: 'allow' },
            expectedRevision: card.revision
          });
          assert.equal(ans.status, 200);
          approved = true;
        }
        const choice = cards.find(c => c.status === 'open' && c.kind === 'choice');
        if (choice && !answered) {
          assert.equal(choice.delivery.mode, 'control_plane');
          const ans = await resolve(choice.id, {
            resolution: { optionId: 'option-0' },
            expectedRevision: choice.revision
          });
          assert.equal(ans.status, 200);
          answered = true;
        }
        if (turns >= 3 && choiceOutputs && !crashed && state?.threadId && host) {
          const child = Number(
            execFileSync('pgrep', ['-P', String(host)], { encoding: 'utf8' }).trim()
          );
          assert.ok(Number.isInteger(child) && child > 1);
          assert.ok(
            execFileSync('ps', ['-p', String(child), '-o', 'command='], {
              encoding: 'utf8'
            }).includes(home + '/.ovld/cx/')
          );
          process.kill(child, 'SIGKILL');
          crashed = true;
        }
        if (crashed && turns >= 4) break;
      }
      assert.ok(approved && answered && crashed && turns >= 4);
      assert.ok(existsSync(home + '/proof.txt'));
      assert.equal(choiceOutputs, 1);
      assert.equal((await list()).filter(c => c.objectiveId === objectiveId).length, 2);
    } finally {
      await client.run("UPDATE objectives SET state='complete' WHERE id=?", [objectiveId]);
      const result = await run;
      model.closeAllConnections();
      model.close();
      assert.equal(result.reason, 'objective-ended');
      assert.equal(result.serverRestarts, 1);
      assert.equal(readSessionState(channelId, home), null);
      assert.deepEqual(readdirSync(home + '/.ovld/cx'), []);
      assert.ok(host > 1);
      assert.throws(() => process.kill(-host, 0), { code: 'ESRCH' });
      rmSync(home, { recursive: true, force: true });
      console.log(result.serverVersion, result.posted, 'events posted');
    }
  });
