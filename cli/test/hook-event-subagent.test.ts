/**
 * Inline subagent delivery reminder (ADR 0193, coo:1574.v5sp).
 *
 * A Claude subagent that attaches to its own inline execution request is bound at PostToolUse;
 * its SubagentStop is blocked once per (session, agent, request) while the Stop delivery status
 * says undelivered. Every other case answers {}.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { BackendClient } from '../src/backend-client.ts';
import { runNativeHookEvent } from '../src/hook-event.ts';
import { writeCachedSessionKey } from '../src/session-key.ts';
import {
  bashInlineAttachRequest,
  bindingFromMcpAttach,
  readSubagentBinding,
  writeInlineAttachReceipt
} from '../src/subagent-binding.ts';

type Payload = Record<string, unknown>;

/** Live Claude Code 2.1.353 mcp_tool hook inputs. */
const fixture = (
  JSON.parse(
    readFileSync(
      new URL(
        '../../connectors/adapters/claude/fixtures/subagent-stop-mcp-tool.json',
        import.meta.url
      ),
      'utf8'
    )
  ) as {
    payload: {
      mcpAttachPostToolUse: Payload;
      subagentStopFirst: Payload;
      subagentStopAfterBlock: Payload;
      unrelatedSubagentStop: Payload;
      bashEnvNames: string[];
    };
  }
).payload;

const SESSION = fixture.subagentStopFirst.session_id as string;
const AGENT = fixture.subagentStopFirst.agent_id as string;
const REQUEST = 'R1';

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'hook-subagent-'));
  const previous = process.env.OVLD_HOME;
  process.env.OVLD_HOME = path.join(root, 'data');
  t.after(() => {
    if (previous === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const requests: Array<{ flags: Record<string, string> }> = [];
  const state = { needed: true, fail: false };
  const backend = {
    post: async <T>(request: Parameters<BackendClient['post']>[0]): Promise<T> => {
      if (state.fail) throw new Error('backend down');
      requests.push(request.body as { flags: Record<string, string> });
      return {
        eventId: null,
        objectiveId: 'objective-uuid',
        sessionId: 'session-uuid',
        deliveryStatus: state.needed
          ? { needed: true, reason: 'Objective coo:1.abcd is still executing.' }
          : { needed: false, reason: null }
      } as T;
    }
  };
  const run = (payload: Payload, env: NodeJS.ProcessEnv = {}, agent = 'claude') =>
    runNativeHookEvent({
      backend,
      agent,
      hookTypeFlag: payload.hook_event_name as string,
      payloadRaw: JSON.stringify(payload),
      workingDirectory: root,
      env
    });
  return { root, requests, state, run };
}

const bashAttach = (agentId: string, command: string, session = SESSION): Payload => ({
  hook_event_name: 'PostToolUse',
  session_id: session,
  agent_id: agentId,
  tool_name: 'Bash',
  tool_input: JSON.stringify({ command })
});

test('the live MCP attach binds the subagent, then SubagentStop blocks once', async t => {
  const { requests, run } = setup(t);
  const bound = await run(fixture.mcpAttachPostToolUse);
  assert.deepEqual(bound.subagentBinding, {
    executionRequestId: REQUEST,
    objectiveId: 'coo:1.abcd'
  });
  assert.deepEqual(bound.hookOutput, {});
  assert.equal(requests.length, 0, 'binding is local only');
  assert.deepEqual(
    readSubagentBinding({ agent: 'claude', nativeSessionId: SESSION, agentId: AGENT }),
    {
      executionRequestId: REQUEST,
      missionId: 'coo:1',
      objectiveId: 'coo:1.abcd',
      sessionKey: 'sess_probe_R1'
    }
  );

  const first = await run(fixture.subagentStopFirst);
  assert.equal(first.hookOutput.decision, 'block');
  assert.match(String(first.hookOutput.reason), /^\[Overlord\] You attached to inline request R1/);
  assert.equal(requests.length, 1);
  // The Stop hook's read-only delivery status for the bound session key.
  assert.deepEqual(requests[0]!.flags, {
    '--hook-type': 'Stop',
    '--mission-id': 'coo:1',
    '--session-key': 'sess_probe_R1'
  });

  const afterBlock = await run(fixture.subagentStopAfterBlock);
  assert.equal(afterBlock.skipped, 'stop_hook_active');
  assert.deepEqual(afterBlock.hookOutput, {});
  // A retry without stop_hook_active is still answered once.
  const retry = await run(fixture.subagentStopFirst);
  assert.equal(retry.skipped, 'already_reminded');
  assert.deepEqual(retry.hookOutput, {});
  assert.equal(requests.length, 1);
});

test('a delivered request is never blocked, and its binding is removed', async t => {
  const { run, state } = setup(t);
  await run(fixture.mcpAttachPostToolUse);
  state.needed = false;
  const stop = await run(fixture.subagentStopFirst);
  assert.equal(stop.skipped, 'delivered');
  assert.deepEqual(stop.hookOutput, {});
  assert.equal(
    readSubagentBinding({ agent: 'claude', nativeSessionId: SESSION, agentId: AGENT }),
    null
  );
});

test('unrelated, unbound, foreign-session and identity-less subagents pass', async t => {
  const { requests, run } = setup(t);
  await run(fixture.mcpAttachPostToolUse);
  assert.equal((await run(fixture.unrelatedSubagentStop)).skipped, 'unbound');
  assert.equal(
    (await run({ ...fixture.subagentStopFirst, session_id: 'another-session' })).skipped,
    'unbound',
    'the same agent_id in another session never matches'
  );
  assert.equal((await run({ ...fixture.subagentStopFirst, agent_id: '' })).skipped, 'not_subagent');
  const noSession = { ...fixture.subagentStopFirst };
  delete noSession.session_id;
  assert.equal((await run(noSession)).skipped, 'not_subagent');
  assert.equal(requests.length, 0);
});

test('the main agent, a failed or mismatched attach, and other tools never bind', async t => {
  const { run } = setup(t);
  const main = await run({ ...fixture.mcpAttachPostToolUse, agent_id: '' });
  assert.equal(main.skipped, 'not_subagent');
  const mismatched = await run({
    ...fixture.mcpAttachPostToolUse,
    tool_input: JSON.stringify({ missionId: 'coo:1', executionRequestId: 'R9' })
  });
  assert.equal(mismatched.skipped, 'attach_unconfirmed');
  const errored = await run({
    ...fixture.mcpAttachPostToolUse,
    tool_response: JSON.stringify([{ type: 'text', text: 'Error: delegation_expired' }])
  });
  assert.equal(errored.skipped, 'attach_unconfirmed');
  const noRequest = await run({
    ...fixture.mcpAttachPostToolUse,
    tool_input: JSON.stringify({ missionId: 'coo:1' })
  });
  assert.equal(noRequest.skipped, 'not_attach');
  const other = await run({
    ...fixture.mcpAttachPostToolUse,
    tool_name: 'mcp__x__overlord_deliver_session'
  });
  assert.equal(other.skipped, 'not_attach');
  assert.equal(
    readSubagentBinding({ agent: 'claude', nativeSessionId: SESSION, agentId: AGENT }),
    null
  );
});

test('a Bash attach binds from the receipt the CLI attach wrote, not from its output', async t => {
  const { run } = setup(t);
  const command =
    'ovld protocol attach --mission-id coo:1 --execution-request-id R7 --agent claude';
  const before = await run(bashAttach(AGENT, command));
  assert.equal(before.skipped, 'attach_unconfirmed', 'no receipt: the attach did not succeed');
  writeInlineAttachReceipt({
    executionRequestId: 'R7',
    missionId: 'coo:1',
    objectiveId: 'coo:1.wxyz',
    sessionKey: 'sess_bash'
  });
  const bound = await run(bashAttach(AGENT, command));
  assert.deepEqual(bound.subagentBinding, { executionRequestId: 'R7', objectiveId: 'coo:1.wxyz' });
  assert.equal(
    (await run(bashAttach(AGENT, 'ovld protocol deliver --summary x'))).skipped,
    'not_attach'
  );
  assert.equal((await run(bashAttach('', command))).skipped, 'not_subagent');
});

test('the parent launch binding never stands in for a subagent', async t => {
  const { root, requests, run } = setup(t);
  writeCachedSessionKey({
    missionId: 'coo:2',
    objectiveId: 'coo:2.pppp',
    workingDirectory: root,
    sessionKey: 'parent-key'
  });
  const launchEnv = { OVERLORD_MISSION_ID: 'coo:2', OVERLORD_OBJECTIVE_ID: 'coo:2.pppp' };
  const stop = await run(fixture.subagentStopFirst, launchEnv);
  assert.equal(stop.skipped, 'unbound');
  assert.equal(requests.length, 0);
});

test('only Claude; backend errors and timeouts fail open without marking', async t => {
  const { run, state, requests } = setup(t);
  await run(fixture.mcpAttachPostToolUse);
  assert.equal((await run(fixture.subagentStopFirst, {}, 'codex')).skipped, 'unsupported_event');
  state.fail = true;
  const down = await run(fixture.subagentStopFirst);
  assert.equal(down.skipped, 'backend_error');
  assert.deepEqual(down.hookOutput, {});
  state.fail = false;
  // The failed read left no reminder marker, so the next stop is still reminded.
  const next = await run(fixture.subagentStopFirst);
  assert.equal(next.hookOutput.decision, 'block');
  assert.equal(requests.length, 1);
});

test('bad payloads answer {}', async t => {
  const { run } = setup(t);
  const result = await runNativeHookEvent({
    backend: { post: async () => ({}) as never },
    agent: 'claude',
    hookTypeFlag: 'SubagentStop',
    payloadRaw: 'not json',
    workingDirectory: tmpdir(),
    env: {}
  });
  assert.deepEqual(result.hookOutput, {});
  const garbage = await run({
    hook_event_name: 'PostToolUse',
    session_id: SESSION,
    agent_id: AGENT,
    tool_name: 'mcp__o__overlord_attach_session',
    tool_input: '{',
    tool_response: '{'
  });
  assert.deepEqual(garbage.hookOutput, {});
});

test('a subagent Bash environment names no agent, so attach cannot bind itself', () => {
  assert.ok(fixture.bashEnvNames.includes('CLAUDE_CODE_SESSION_ID'));
  assert.equal(
    fixture.bashEnvNames.some(name => /AGENT_ID/.test(name)),
    false
  );
});

test('attach recognizers', () => {
  assert.equal(
    bashInlineAttachRequest('ovld protocol attach --execution-request-id=abc-1'),
    'abc-1'
  );
  assert.equal(
    bashInlineAttachRequest(
      "ovld protocol attach --mission-id coo:1 --execution-request-id 'f1609979-5041'"
    ),
    'f1609979-5041'
  );
  assert.equal(bashInlineAttachRequest('ovld protocol attach --mission-id coo:1'), null);
  assert.equal(bashInlineAttachRequest('echo protocol attach; x --execution-request-id R1'), null);
  assert.equal(
    bindingFromMcpAttach(
      { executionRequestId: 'R1' },
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              coordination: { executionRequestId: 'R1' },
              sessionKey: 'k',
              mission: { id: 'uuid' }
            })
          }
        ]
      }
    )?.missionId,
    'uuid'
  );
});
