import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MAX_AGENT_SESSION_PAYLOAD_BYTES, readBoundedStdin } from '../dist/agent-session/event.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('native stdin reader stops after the byte ceiling', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ovld-bounded-stdin-'));
  const exactPath = path.join(directory, 'exact.json');
  const oversizedPath = path.join(directory, 'oversized.json');
  writeFileSync(exactPath, 'x'.repeat(MAX_AGENT_SESSION_PAYLOAD_BYTES));
  writeFileSync(oversizedPath, 'x'.repeat(MAX_AGENT_SESSION_PAYLOAD_BYTES + 64));

  const exactDescriptor = openSync(exactPath, 'r');
  const oversizedDescriptor = openSync(oversizedPath, 'r');
  try {
    assert.equal(
      readBoundedStdin(MAX_AGENT_SESSION_PAYLOAD_BYTES, exactDescriptor)?.length,
      MAX_AGENT_SESSION_PAYLOAD_BYTES
    );
    assert.equal(readBoundedStdin(MAX_AGENT_SESSION_PAYLOAD_BYTES, oversizedDescriptor), null);
  } finally {
    closeSync(exactDescriptor);
    closeSync(oversizedDescriptor);
  }
});

/**
 * Migration parity, asserted at the source of truth rather than only in the fixture.
 *
 * The normalized event registration is additive. If someone removes the native protocol
 * registrations, delivery-time change attribution and follow-up capture both break, and neither
 * failure is visible until a delivery comes back empty.
 */
test('Claude Channel 1 protocol registrations survive as fail-open mcp_tool hooks', () => {
  type Hook = {
    type: string;
    server?: string;
    tool?: string;
    command?: string;
    onFailure?: string;
    timeout?: number;
  };
  const hooks = JSON.parse(
    readFileSync(path.join(repoRoot, 'connectors/adapters/claude/hooks/hooks.json'), 'utf8')
  ) as { hooks: Record<string, { matcher?: string; hooks: Hook[] }[]> };

  const hooksFor = (event: string): Hook[] =>
    (hooks.hooks[event] ?? []).flatMap(entry => entry.hooks);
  const toolsFor = (event: string) => hooksFor(event).map(hook => hook.tool);

  assert.deepEqual(toolsFor('PostToolUse'), [
    'overlord_hook_post_tool_use',
    'overlord_hook_subagent_attach',
    'overlord_hook_subagent_attach'
  ]);
  // Inline subagent delivery reminder (ADR 0193). Only Overlord's own MCP attach result is
  // templated as a tool response; the Bash entry reads the attach receipt instead.
  assert.deepEqual(toolsFor('SubagentStop'), ['overlord_hook_subagent_stop']);
  const withResponse = (hooks.hooks.PostToolUse ?? []).filter(entry =>
    JSON.stringify(entry).includes('${tool_response}')
  );
  assert.deepEqual(
    withResponse.map(entry => entry.matcher),
    ['mcp__.*__overlord_attach_session']
  );
  assert.equal(JSON.stringify(hooks.hooks.SubagentStop).includes('last_assistant_message'), false);
  assert.deepEqual(toolsFor('UserPromptSubmit'), ['overlord_hook_user_prompt_submit']);
  assert.deepEqual(toolsFor('Stop'), ['overlord_hook_stop']);
  // Claude Code 2.1.335+ (ADR 0192); older versions ignore the entry and keep the others.
  assert.deepEqual(toolsFor('Interrupt'), ['overlord_hook_interrupt']);
  for (const hook of Object.keys(hooks.hooks).flatMap(hooksFor)) {
    assert.equal(hook.type, 'mcp_tool');
    assert.equal(hook.server, 'plugin:overlord:overlord-hooks');
    assert.equal(hook.command, undefined);
    // Capture, follow-up and Stop fail open.
    // Claude Code 2.1.353 can block an mcp_tool hook whose server connection is lost unless
    // onFailure is continue (fixtures/probe-fail-open-disconnect.json).
    assert.equal(hook.onFailure, 'continue');
    assert.ok(typeof hook.timeout === 'number' && hook.timeout > 0, 'explicit timeout');
  }
  assert.equal(hooksFor('PermissionRequest').length, 0);
  assert.equal(hooksFor('PreToolUse').length, 0);
  assert.equal(hooksFor('SessionStart').length, 0);
});
