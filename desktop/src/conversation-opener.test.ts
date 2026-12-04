import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canDispatchExternalNavigation, openCodexConversation } from './conversation-opener.js';

const missionId = '00000000-0000-0000-0000-000000000001';
const objectiveId = '00000000-0000-0000-0000-000000000002';
const linkId = '00000000-0000-0000-0000-000000000003';
const executionTargetId = '00000000-0000-0000-0000-000000000004';
const workspaceId = '00000000-0000-0000-0000-000000000005';
const url = 'codex://threads/00000000-0000-0000-0000-000000000006';
const link = {
  id: linkId,
  provider: 'codex',
  kind: 'codex_local_thread',
  url,
  capturedAt: '2026-12-04T12:00:00Z',
  executionTargetId
};
const request = { missionId, objectiveId, linkId };

function fixture({
  mission = { id: missionId, workspaceId, conversationLinksByObjective: { [objectiveId]: [link] } },
  settings: currentSettings = { executionTargetId },
  ...overrides
}: Partial<Parameters<typeof openCodexConversation>[0]> & {
  mission?: { id: string; workspaceId: string; conversationLinksByObjective?: unknown } | null;
  settings?: { executionTargetId: string | null };
} = {}) {
  const reads: string[] = [];
  const opened: string[] = [];
  return {
    reads,
    opened,
    run: () =>
      openCodexConversation({
        payload: request,
        isTrustedSender: () => true,
        platform: 'darwin',
        readApi: async path => {
          reads.push(path);
          return path.startsWith('/api/missions/') ? mission : currentSettings;
        },
        openExternal: async url => {
          opened.push(url);
        },
        ...overrides
      })
  };
}

test('opens the exact saved thread after reading the owner projection and the mission workspace target', async () => {
  const { run, reads, opened } = fixture();
  assert.equal(await run(), 'opened');
  assert.deepEqual(reads, [
    `/api/missions/${missionId}`,
    `/api/workspaces/${workspaceId}/launch-settings`
  ]);
  assert.deepEqual(opened, [url]);
});

test('resolves the co-located machine through the legacy Local workspace', async () => {
  const { run, reads } = fixture({
    mission: {
      id: missionId,
      workspaceId: 'local-workspace',
      conversationLinksByObjective: { [objectiveId]: [link] }
    }
  });
  assert.equal(await run(), 'opened');
  assert.equal(reads[1], '/api/workspaces/local-workspace/launch-settings');
});

test('rejects untrusted frames, non-Mac senders and invalid reference IDs before reading', async () => {
  for (const overrides of [
    { isTrustedSender: () => false },
    { platform: 'linux' },
    { payload: { ...request, missionId: '../settings' } }
  ]) {
    const { run, reads, opened } = fixture(overrides);
    assert.equal(await run(), 'unavailable');
    assert.deepEqual(reads, []);
    assert.deepEqual(opened, []);
  }
});

test('rejects missing references, wrong objectives, old payloads, and wrong targets', async () => {
  for (const overrides of [
    { mission: null },
    { mission: { id: missionId, workspaceId } },
    { mission: { id: missionId, workspaceId, conversationLinksByObjective: { other: [link] } } },
    { settings: { executionTargetId: '00000000-0000-0000-0000-000000000009' } },
    { settings: { executionTargetId: null } }
  ]) {
    const { run, opened } = fixture(overrides);
    assert.equal(await run(), 'unavailable');
    assert.deepEqual(opened, []);
  }
});

test('rejects altered and unsupported routes despite an otherwise authorized reference', async () => {
  for (const invalid of [
    `${url}?hostId=durable`,
    `${url}#payload`,
    url.replace('codex:', 'https:'),
    url.replace('codex:', 'vscod:'),
    url.replace('codex:', 'file:'),
    `${url.slice(0, -1)}\n`
  ]) {
    const { run, opened } = fixture({
      mission: {
        id: missionId,
        workspaceId,
        conversationLinksByObjective: { [objectiveId]: [{ ...link, url: invalid }] }
      }
    });
    assert.equal(await run(), 'unavailable');
    assert.deepEqual(opened, []);
  }
});

test('rechecks the sender before dispatch and suppresses raw OS errors', async () => {
  let senderChecks = 0;
  const navigated = fixture({ isTrustedSender: () => ++senderChecks === 1 });
  assert.equal(await navigated.run(), 'unavailable');
  assert.deepEqual(navigated.opened, []);

  const rejected = fixture({
    openExternal: async url => {
      throw new Error(`The OS failed to open ${url}`);
    }
  });
  assert.equal(await rejected.run(), 'os-rejected');
});

test('ordinary navigation cannot dispatch Codex, and preserves browser and editor handoffs', () => {
  for (const candidate of [url, url.replace('codex:', 'CODEX:'), ` \t${url}\n`]) {
    assert.equal(canDispatchExternalNavigation(URL.parse(candidate)), false);
  }
  assert.equal(canDispatchExternalNavigation(URL.parse('https://example.com')), true);
  assert.equal(canDispatchExternalNavigation(URL.parse('vscode://file/repo/README.md')), true);
});
