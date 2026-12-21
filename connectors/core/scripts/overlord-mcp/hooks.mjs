import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';

import { DEFAULT_AGENT, OVLD_BIN } from './config.mjs';

// ---------------------------------------------------------------------------------------------
// Hook tools (`--hooks` mode)
//
// The harness calls these from `mcp_tool` hooks (Claude Code >= 2.1.328). They hold no business
// logic: each one gates, rebuilds the native hook payload from the templated hook `input`, spawns
// the SAME `ovld` command the CLI fallback uses with that payload on stdin, and maps its stdout to
// the hook answer. The CLI remains the implementation and the direct fallback.
//
// Rules for every hook tool:
// - Answer with exactly one JSON object as text, `{}` at minimum.
// - Scope gate before any spawn: an unbound session costs one environment read and at most one
//   `stat`. This duplicates only the cheap part of the CLI's own gate (cli/src/hook-binding.ts).
// - Each tool answers only its own event name.
// ---------------------------------------------------------------------------------------------

/** Tool name -> native event it serves and the templated hook inputs it accepts. */
const HOOK_TOOLS = {
  overlord_hook_user_prompt_submit: {
    event: 'UserPromptSubmit',
    fields: ['hook_event_name', 'session_id', 'cwd', 'prompt']
  },
  overlord_hook_post_tool_use: {
    event: 'PostToolUse',
    fields: ['hook_event_name', 'session_id', 'cwd', 'tool_name', 'tool_use_id', 'tool_input']
  },
  overlord_hook_stop: {
    event: 'Stop',
    fields: ['hook_event_name', 'session_id', 'cwd', 'stop_hook_active', 'background_tasks']
  },
  // Claude Code 2.1.335+: who stopped the turn (ADR 0192). Older versions ignore the event.
  overlord_hook_interrupt: {
    event: 'Interrupt',
    fields: ['hook_event_name', 'session_id', 'cwd', 'prompt_id', 'source', 'reason', 'via']
  },
  // Inline subagent delivery reminder (ADR 0193): bind a subagent's own inline attach, then
  // remind it once at its SubagentStop while the request is undelivered.
  overlord_hook_subagent_attach: {
    event: 'PostToolUse',
    fields: [
      'hook_event_name',
      'session_id',
      'cwd',
      'agent_id',
      'tool_name',
      'tool_input',
      'tool_response'
    ]
  },
  overlord_hook_subagent_stop: {
    event: 'SubagentStop',
    fields: ['hook_event_name', 'session_id', 'cwd', 'agent_id', 'stop_hook_active']
  }
};

/** Object-valued hook fields arrive JSON-encoded through `${path}` templating. */
const HOOK_JSON_FIELDS = new Set(['tool_input', 'tool_response', 'background_tasks']);
/** Follow-up recording keeps the old fire-and-forget latency: answer by then, finish later. */
const HOOK_PROMPT_BUDGET_MS = 3_000;
const HOOK_CAPTURE_BUDGET_MS = 10_000;
/** The Stop delivery-reminder step: one bounded backend read. */
const HOOK_STOP_STEP_BUDGET_MS = 10_000;
/** The Interrupt record: one bounded backend write; the answer is always `{}`. */
const HOOK_INTERRUPT_BUDGET_MS = 5_000;
/** The subagent attach binding is local only; the SubagentStop step is one bounded read. */
const HOOK_SUBAGENT_BIND_BUDGET_MS = 5_000;
const HOOK_SUBAGENT_STOP_BUDGET_MS = 10_000;
const HOOK_MAX_STDOUT_CHARS = 1_000_000;
/** Same patterns as cli/src/subagent-binding.ts; the CLI re-checks and confirms. */
const BASH_INLINE_ATTACH = /\bprotocol\s+attach\b[^\n;&|]*?--execution-request-id(?:\s+|=)/;
const MCP_ATTACH_TOOL = /^mcp__.+__overlord_attach_session$/;

function hookAnswer(output) {
  return { content: [{ type: 'text', text: JSON.stringify(output) }] };
}

function envValue(name) {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Rebuild the native payload: allowlisted fields, decoded values, no empty templated paths. */
function rebuildHookPayload(toolName, args) {
  const spec = HOOK_TOOLS[toolName];
  const payload = {};
  if (!spec || !args || typeof args !== 'object') return payload;
  for (const field of spec.fields) {
    const value = args[field];
    // A missing `${path}` substitutes as "".
    if (value === undefined || value === null || value === '') continue;
    if (HOOK_JSON_FIELDS.has(field)) {
      if (typeof value !== 'string') {
        payload[field] = value;
        continue;
      }
      try {
        payload[field] = JSON.parse(value);
      } catch {
        // An undecodable object field is dropped; the codec then sees no input.
      }
      continue;
    }
    if (field === 'stop_hook_active') {
      payload[field] = value === true || value === 'true';
      continue;
    }
    payload[field] = value;
  }
  return payload;
}

function hookDataDir() {
  const override = envValue('OVLD_HOME');
  return override ? path.resolve(override) : path.join(os.homedir(), '.ovld');
}

/**
 * Whether this server belongs to a Claude session started from inside another Claude session
 * (`claude -p` run from a Bash tool). Claude Code exports `CLAUDE_PID` to its tool processes but
 * not to its MCP servers, so a hooks server that sees a `CLAUDE_PID` other than its own parent's
 * inherited it from an outer session (fixtures/nested-session-identity.json). Such a session has
 * its own native session id, yet it inherits the outer launch environment.
 */
function isNestedSession() {
  const outer = envValue('CLAUDE_PID');
  return outer !== null && outer !== String(process.ppid);
}

/**
 * The launch environment binds the session Overlord launched, not a nested one. A nested session
 * may still bind through the native-session index, under its own native id, if its agent attached.
 */
const LAUNCH_BINDING_ENV = [
  'OVERLORD_MISSION_ID',
  'MISSION_ID',
  'OVERLORD_OBJECTIVE_ID',
  'OVERLORD_SESSION_CHANNEL_ID',
  'OVERLORD_SESSION_CHANNEL_TOKEN',
  'SESSION_KEY'
];

function hasLaunchMission() {
  if (isNestedSession()) return false;
  return Boolean(
    envValue('OVERLORD_MISSION_ID') || envValue('MISSION_ID') || envValue('OVERLORD_OBJECTIVE_ID')
  );
}

/** Same key as cli/src/hook-binding.ts `nativeSessionIndexPath`. */
function hasIndexedSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const key = createHash('sha256').update(`${DEFAULT_AGENT}\0${sessionId}`).digest('hex');
  return existsSync(path.join(hookDataDir(), 'native-session-index', key));
}

/** Same key as cli/src/subagent-binding.ts `subagentBindingPath`. */
function hasSubagentBinding(sessionId, agentId) {
  const key = createHash('sha256')
    .update(`${DEFAULT_AGENT}\0${sessionId}\0${agentId}`)
    .digest('hex');
  return existsSync(path.join(hookDataDir(), 'hook-subagent-bindings', key));
}

/** Only a subagent's (non-empty agent_id) attach to an inline request can bind. */
function isSubagentInlineAttach(payload) {
  if (typeof payload.session_id !== 'string' || typeof payload.agent_id !== 'string') return false;
  const input = payload.tool_input;
  if (!input || typeof input !== 'object') return false;
  if (payload.tool_name === 'Bash') {
    return typeof input.command === 'string' && BASH_INLINE_ATTACH.test(input.command);
  }
  return (
    typeof payload.tool_name === 'string' &&
    MCP_ATTACH_TOOL.test(payload.tool_name) &&
    typeof input.executionRequestId === 'string' &&
    input.executionRequestId !== ''
  );
}

function hookCwd(payload) {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  try {
    if (cwd && path.isAbsolute(cwd) && statSync(cwd).isDirectory()) return cwd;
  } catch {
    // Fall back to the server's own directory (the session's project directory).
  }
  return process.cwd();
}

/**
 * Spawn one fixed `ovld` command with the payload on stdin. Argv is fixed per tool: no payload
 * value ever reaches it. Resolves at exit or at the budget, whichever is first; past the budget
 * the child keeps running.
 */
function runOvldHook(argv, payload, { cwd, timeoutMs, keepLaunchBinding = false }) {
  return new Promise(resolve => {
    const env = { ...process.env, AGENT_IDENTIFIER: process.env.AGENT_IDENTIFIER ?? DEFAULT_AGENT };
    // A nested session must not reach the outer launch binding through the CLI either. File
    // capture keeps it: the nested process edits the same checkout for the same objective.
    if (!keepLaunchBinding && isNestedSession()) {
      for (const name of LAUNCH_BINDING_ENV) delete env[name];
    }
    let child;
    try {
      child = spawn(OVLD_BIN, argv, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch {
      resolve({ done: false, code: null, stdout: '' });
      return;
    }
    let stdout = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ done: false, code: null, stdout: '' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      if (stdout.length < HOOK_MAX_STDOUT_CHARS) stdout += data;
    });
    child.on('error', () => finish({ done: false, code: null, stdout: '' }));
    child.on('close', code => finish({ done: true, code, stdout }));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function parseHookObject(text) {
  try {
    const value = JSON.parse(String(text).trim());
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** `ovld protocol hook-event --agent <key>` prints a result whose `hookOutput` is the answer. */
function hookEventOutput(result) {
  const parsed = result.done && result.code === 0 ? parseHookObject(result.stdout) : null;
  const output = parsed?.hookOutput;
  return output && typeof output === 'object' && !Array.isArray(output) ? output : {};
}

export async function callHookTool(name, args) {
  const spec = Object.hasOwn(HOOK_TOOLS, name) ? HOOK_TOOLS[name] : null;
  if (!spec) throw new Error(`Unknown tool: ${name}`);
  const payload = rebuildHookPayload(name, args);
  if (payload.hook_event_name !== spec.event) return hookAnswer({});
  const cwd = hookCwd(payload);

  if (name === 'overlord_hook_post_tool_use') {
    // File capture needs the explicit launch objective; the native-session index never applies.
    if (!envValue('OVERLORD_OBJECTIVE_ID')) return hookAnswer({});
    await runOvldHook(['protocol', 'capture-change', '--agent', DEFAULT_AGENT], payload, {
      cwd,
      timeoutMs: HOOK_CAPTURE_BUDGET_MS,
      keepLaunchBinding: true
    });
    return hookAnswer({});
  }

  if (spec.event === 'UserPromptSubmit') {
    if (!hasLaunchMission() && !hasIndexedSession(payload.session_id)) return hookAnswer({});
    const result = await runOvldHook(
      [
        'protocol',
        'hook-event',
        '--agent',
        DEFAULT_AGENT,
        '--hook-type',
        'UserPromptSubmit',
        '--payload-file',
        '-'
      ],
      payload,
      { cwd, timeoutMs: HOOK_PROMPT_BUDGET_MS }
    );
    return hookAnswer(hookEventOutput(result));
  }

  if (spec.event === 'Stop') {
    if (!hasLaunchMission() && !hasIndexedSession(payload.session_id)) return hookAnswer({});
    const result = await runOvldHook(
      [
        'protocol',
        'hook-event',
        '--agent',
        DEFAULT_AGENT,
        '--hook-type',
        'Stop',
        '--payload-file',
        '-'
      ],
      payload,
      { cwd, timeoutMs: HOOK_STOP_STEP_BUDGET_MS }
    );
    return hookAnswer(hookEventOutput(result));
  }

  if (spec.event === 'Interrupt') {
    if (!hasLaunchMission() && !hasIndexedSession(payload.session_id)) return hookAnswer({});
    await runOvldHook(
      [
        'protocol',
        'hook-event',
        '--agent',
        DEFAULT_AGENT,
        '--hook-type',
        'Interrupt',
        '--payload-file',
        '-'
      ],
      payload,
      { cwd, timeoutMs: HOOK_INTERRUPT_BUDGET_MS }
    );
    return hookAnswer({});
  }

  if (name === 'overlord_hook_subagent_attach') {
    // Neither the launch environment nor the native-session index
    // applies: they name the parent's objective.
    if (!isSubagentInlineAttach(payload)) return hookAnswer({});
    await runOvldHook(
      [
        'protocol',
        'hook-event',
        '--agent',
        DEFAULT_AGENT,
        '--hook-type',
        'PostToolUse',
        '--payload-file',
        '-'
      ],
      payload,
      { cwd, timeoutMs: HOOK_SUBAGENT_BIND_BUDGET_MS }
    );
    return hookAnswer({});
  }

  if (spec.event === 'SubagentStop') {
    if (payload.stop_hook_active === true) return hookAnswer({});
    if (typeof payload.session_id !== 'string' || typeof payload.agent_id !== 'string') {
      return hookAnswer({});
    }
    if (!hasSubagentBinding(payload.session_id, payload.agent_id)) return hookAnswer({});
    const result = await runOvldHook(
      [
        'protocol',
        'hook-event',
        '--agent',
        DEFAULT_AGENT,
        '--hook-type',
        'SubagentStop',
        '--payload-file',
        '-'
      ],
      payload,
      { cwd, timeoutMs: HOOK_SUBAGENT_STOP_BUDGET_MS }
    );
    return hookAnswer(hookEventOutput(result));
  }
}
