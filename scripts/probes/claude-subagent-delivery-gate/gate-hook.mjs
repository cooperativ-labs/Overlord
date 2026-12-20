#!/usr/bin/env node
// Prototype SubagentStop delivery gate for inline Claude workers (coo:1566.ey4s). NOT SHIPPED.
//
// One command hook script serves two events:
// - PostToolUse inside a subagent: when the subagent attaches to an inline request
//   (`ovld protocol attach --execution-request-id <id>` in Bash, or the MCP attach tool with
//   executionRequestId), bind (parent session_id, agent_id) to that request.
// - SubagentStop: if that binding exists and the request is not delivered, block ONCE with a
//   reminder. Every other case, and every error, answers {} (fail open).
//
// State lives under GATE_STATE (one directory per probe run). In a shipped version the binding
// would live in the CLI's hook state and the delivered check would be the existing Stop
// deliveryStatus read for the bound session key.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const STATE = process.env.GATE_STATE;
const LOG = process.env.GATE_LOG;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function log(entry) {
  if (LOG) appendFileSync(LOG, JSON.stringify({ at: Date.now(), ...entry }) + '\n');
}

function answer(output, entry) {
  log({ ...entry, output });
  process.stdout.write(JSON.stringify(output));
  process.exit(0);
}

const key = (...parts) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32);

/** The inline request a subagent attached to, read from the attach call it made. */
function attachedRequest(payload) {
  const input = payload.tool_input ?? {};
  if (payload.tool_name === 'Bash' && typeof input.command === 'string') {
    const match = /\battach\b.*--execution-request-id[ =]([^\s'"]+)/.exec(input.command);
    return match && REQUEST_ID.test(match[1]) ? match[1] : null;
  }
  if (typeof payload.tool_name === 'string' && /overlord_attach_session$/.test(payload.tool_name)) {
    const id = input.executionRequestId;
    return typeof id === 'string' && REQUEST_ID.test(id) ? id : null;
  }
  return null;
}

function succeeded(payload) {
  const response = payload.tool_response;
  if (!response || typeof response !== 'object') return true;
  if (response.interrupted === true || response.is_error === true) return false;
  return true;
}

async function main() {
  if (process.env.GATE_FAIL === 'throw') throw new Error('simulated hook failure');
  if (process.env.GATE_FAIL === 'exit') process.exit(1);
  if (process.env.GATE_FAIL === 'hang') await new Promise(() => {});
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const payload = JSON.parse(raw || '{}');
  const event = payload.hook_event_name;
  const session = typeof payload.session_id === 'string' ? payload.session_id : '';
  const agent = typeof payload.agent_id === 'string' ? payload.agent_id : '';
  const base = { event, session, agent };
  if (!STATE) answer({}, { ...base, skipped: 'no_state' });
  mkdirSync(path.join(STATE, 'bindings'), { recursive: true });
  mkdirSync(path.join(STATE, 'reminded'), { recursive: true });
  mkdirSync(path.join(STATE, 'delivered'), { recursive: true });

  if (event === 'PostToolUse') {
    if (!session || !agent) answer({}, { ...base, skipped: 'main_agent' });
    const requestId = attachedRequest(payload);
    if (!requestId || !succeeded(payload)) answer({}, { ...base, skipped: 'not_attach' });
    writeFileSync(path.join(STATE, 'bindings', key(session, agent)), requestId);
    answer({}, { ...base, bound: requestId });
  }

  if (event === 'SubagentStop') {
    if (!session || !agent) answer({}, { ...base, skipped: 'missing_identity' });
    const bindingFile = path.join(STATE, 'bindings', key(session, agent));
    if (!existsSync(bindingFile)) answer({}, { ...base, skipped: 'unbound' });
    const requestId = readFileSync(bindingFile, 'utf8').trim();
    if (existsSync(path.join(STATE, 'delivered', requestId)))
      answer({}, { ...base, requestId, skipped: 'delivered' });
    if (payload.stop_hook_active === true)
      answer({}, { ...base, requestId, skipped: 'stop_hook_active' });
    const marker = path.join(STATE, 'reminded', key(session, agent, requestId));
    if (existsSync(marker)) answer({}, { ...base, requestId, skipped: 'already_reminded' });
    writeFileSync(marker, String(Date.now()));
    answer(
      {
        decision: 'block',
        reason:
          `[Overlord] Inline request ${requestId} has not been delivered. If the work is ` +
          'complete, deliver it now. If you cannot, say why in your report. This reminder is shown once.'
      },
      { ...base, requestId, blocked: true }
    );
  }
  answer({}, { ...base, skipped: 'other_event' });
}

main().catch(error => {
  // Fail open: a gate error must never hold a subagent.
  log({ error: String(error?.message ?? error) });
  process.stdout.write('{}');
  process.exit(0);
});
