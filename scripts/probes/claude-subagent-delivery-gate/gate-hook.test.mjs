// Deterministic controls for the prototype gate (coo:1566.ey4s):
// node --test scripts/probes/claude-subagent-delivery-gate/gate-hook.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gate-hook.mjs');

function run(state, payload, extraEnv = {}) {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    env: { PATH: process.env.PATH, GATE_STATE: state, ...extraEnv },
    timeout: 5000
  });
  assert.equal(result.status, 0);
  return JSON.parse(result.stdout.toString() || '{}');
}

const attach = (session, agent, request, toolName = 'Bash') => ({
  hook_event_name: 'PostToolUse',
  session_id: session,
  agent_id: agent,
  tool_name: toolName,
  tool_input:
    toolName === 'Bash'
      ? { command: `ovld protocol attach --mission-id coo:1 --execution-request-id ${request}` }
      : { executionRequestId: request },
  tool_response: { stdout: '{}' }
});
const stop = (session, agent, active = false) => ({
  hook_event_name: 'SubagentStop',
  session_id: session,
  agent_id: agent,
  stop_hook_active: active
});

test('blocks once for the bound undelivered worker, then fails open', () => {
  const state = mkdtempSync(path.join(tmpdir(), 'gate-'));
  run(state, attach('S1', 'A1', 'R1'));
  assert.equal(run(state, stop('S1', 'A1')).decision, 'block');
  assert.deepEqual(run(state, stop('S1', 'A1')), {}); // retry without stop_hook_active
  assert.deepEqual(run(state, stop('S1', 'A1', true)), {});
});

test('MCP attach binds too; a delivered worker is never blocked', () => {
  const state = mkdtempSync(path.join(tmpdir(), 'gate-'));
  run(state, attach('S1', 'A2', 'R2', 'mcp__overlord__overlord_attach_session'));
  mkdirSync(path.join(state, 'delivered'), { recursive: true });
  writeFileSync(path.join(state, 'delivered', 'R2'), 'yes');
  assert.deepEqual(run(state, stop('S1', 'A2')), {});
});

test('missing identity, unrelated subagents, separate sessions and the main agent are untouched', () => {
  const state = mkdtempSync(path.join(tmpdir(), 'gate-'));
  run(state, attach('S1', 'A1', 'R1'));
  assert.deepEqual(run(state, { hook_event_name: 'SubagentStop', session_id: 'S1' }), {});
  assert.deepEqual(run(state, { hook_event_name: 'SubagentStop', agent_id: 'A1' }), {});
  assert.deepEqual(run(state, stop('S1', 'A9')), {}); // unrelated subagent
  assert.deepEqual(run(state, stop('S2', 'A1')), {}); // same agent id, another session
  // The main agent's own attach never binds.
  run(state, { ...attach('S1', '', 'R5') });
  assert.deepEqual(run(state, stop('S1', '')), {});
  // A failed attach never binds.
  run(state, { ...attach('S3', 'A3', 'R3'), tool_response: { is_error: true } });
  assert.deepEqual(run(state, stop('S3', 'A3')), {});
});

test('every failure answers {} with exit 0', () => {
  const state = mkdtempSync(path.join(tmpdir(), 'gate-'));
  run(state, attach('S1', 'A1', 'R1'));
  assert.deepEqual(run(state, stop('S1', 'A1'), { GATE_FAIL: 'throw' }), {});
  const bad = spawnSync(process.execPath, [hook], {
    input: 'not json',
    env: { PATH: process.env.PATH, GATE_STATE: state }
  });
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout.toString(), '{}');
  assert.deepEqual(run(state, stop('S1', 'A1'), { GATE_STATE: '' }), {});
});
