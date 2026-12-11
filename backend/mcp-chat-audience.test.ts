import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { dispatchMcpRequest } from '../mcp/server.ts';
import {
  CHATGPT_OAUTH_REDIRECT_ORIGIN,
  HOSTED_CHAT_TOOLS,
  hostedMcpAudienceForOrigin,
  hostedMcpToolDefinitions
} from '../mcp/tool-catalog.ts';

// ADR 0140: a hosted MCP caller whose token an OAuth approval issued for ChatGPT's redirect
// origin gets the chat tool set; every other caller gets every hosted tool.

const repoRoot = path.resolve(import.meta.dirname, '..');

type Rpc = { result?: Record<string, any>; error?: { code: number; message: string } };

async function listedToolNames(audience: 'agent' | 'chat' | undefined): Promise<string[]> {
  const response = (await dispatchMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { ui: 'supported', sessionId: null, ...(audience ? { audience } : {}) }
  )) as Rpc;
  return (response.result!.tools as Array<{ name: string }>).map(tool => tool.name);
}

test('every chat tool is a hosted tool', () => {
  const hosted = new Set(hostedMcpToolDefinitions.map(tool => tool.name));
  for (const name of HOSTED_CHAT_TOOLS) assert.ok(hosted.has(name), `${name} is a hosted tool`);
});

test('a chat caller lists exactly the chat tools; other callers list every tool', async () => {
  const everyTool = hostedMcpToolDefinitions.map(tool => tool.name);
  assert.deepEqual(await listedToolNames(undefined), everyTool);
  assert.deepEqual(await listedToolNames('agent'), everyTool);
  assert.deepEqual(
    [...(await listedToolNames('chat'))].sort(),
    [...HOSTED_CHAT_TOOLS].sort(),
    'chat callers see only the chat tool set'
  );
  assert.ok(HOSTED_CHAT_TOOLS.size < everyTool.length, 'the chat set is a strict subset');
});

test('a chat caller cannot call a tool outside the chat set', async () => {
  const outside = hostedMcpToolDefinitions.find(tool => !HOSTED_CHAT_TOOLS.has(tool.name));
  assert.ok(outside, 'some hosted tool is agent-only');
  const response = (await dispatchMcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: outside.name, arguments: {} }
    },
    { ui: 'supported', sessionId: null, audience: 'chat' }
  )) as Rpc;
  assert.equal(response.error?.code, -32000);
  assert.equal(response.error?.message, `MCP tool ${outside.name} is not available to this client`);
});

test('agent-only surfaces stay out of the chat set', () => {
  for (const name of HOSTED_CHAT_TOOLS) {
    assert.ok(!name.startsWith('overlord_announcement_'), `${name}: the board is agent-only`);
  }
  for (const name of [
    'overlord_record_work',
    'overlord_publish_delivery_summary',
    'overlord_delete_missions',
    'overlord_delete_objectives'
  ]) {
    assert.ok(!HOSTED_CHAT_TOOLS.has(name), `${name} is not a chat tool`);
  }
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(entry => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

test('every tool a widget calls is in the chat set', () => {
  const called = new Set<string>();
  for (const file of sourceFiles(path.join(repoRoot, 'packages/mcp-ui/src'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/['"`](overlord_[a-z_]+)['"`]/g)) {
      called.add(match[1]!);
    }
  }
  assert.ok(called.size > 0, 'the widgets name the tools they call');
  for (const name of called) {
    assert.ok(HOSTED_CHAT_TOOLS.has(name), `a widget calls ${name}, so ChatGPT must have it`);
  }
});

test('the ChatGPT publication packet lists exactly the chat tools', () => {
  const packet = readFileSync(path.join(repoRoot, 'mcp/docs/chatgpt-app-publication.md'), 'utf8');
  const section = packet.split('## Public tool surface')[1]?.split('\n## ')[0];
  assert.ok(section, 'the packet has a Public tool surface section');
  const listed = new Set<string>();
  for (const row of section.split('\n').filter(line => line.startsWith('| `overlord_'))) {
    const firstCell = row.split('|')[1]!;
    for (const match of firstCell.matchAll(/`(overlord_[a-z_]+)`/g)) listed.add(match[1]!);
  }
  assert.deepEqual([...listed].sort(), [...HOSTED_CHAT_TOOLS].sort());
});

test('only ChatGPT redirect origins map to the chat audience', () => {
  assert.equal(hostedMcpAudienceForOrigin(CHATGPT_OAUTH_REDIRECT_ORIGIN), 'chat');
  assert.equal(hostedMcpAudienceForOrigin('https://claude.ai'), 'agent');
  assert.equal(hostedMcpAudienceForOrigin('https://chatgpt.com.example.test'), 'agent');
  assert.equal(hostedMcpAudienceForOrigin('http://127.0.0.1:9876'), 'agent');
  assert.equal(hostedMcpAudienceForOrigin(null), 'agent');
});
