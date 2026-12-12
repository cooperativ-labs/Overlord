import type { ActionItem, ActionItemsView } from '@overlord/contract/mcp-render';
import { compareActionItems } from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  actionItemsText,
  fitActionItems,
  renderHumanActionItems
} from '../mcp/render-action-items.ts';
import { hostedMcpToolDefinitions } from '../mcp/tool-catalog.ts';
import { readHostedMcpWidget } from '../mcp/widgets.ts';

import { stubWidgetDist } from './mcp-widget-fixture.ts';

/** The MCP Human Action Items render tool and its write companions (ADR 0131). */

const NOW = new Date('2026-12-09T10:00:00.000Z');

function item(over: Partial<ActionItem> = {}): ActionItem {
  return {
    id: 'i-1',
    kind: 'human_action',
    text: 'Run the pending migration on production',
    category: 'database',
    blocking: true,
    reason: 'The export page reads a column the migration adds.',
    command: 'yarn db:migrate',
    verify: 'The migration ledger lists the new entry.',
    link: null,
    options: null,
    allowsFreeText: null,
    answerable: null,
    notAnswerableReason: null,
    revision: 1,
    project: { id: 'p-1', name: 'Clear Comply', workspaceId: 'w-1' },
    mission: {
      id: 'm-1',
      displayId: 'cc:412',
      title: 'Wage finding exports',
      route: '/projects/p-1/missions/m-1',
      url: null
    },
    objective: { id: 'o-1', displayId: 'cc:412.p3ra', key: 'p3ra' },
    reportedAt: '2026-12-09T09:00:00.000Z',
    ...over
  };
}

const CHOICE = item({
  id: 'r-1',
  kind: 'choice',
  text: 'Which source should order the In Review section?',
  category: null,
  blocking: false,
  reason: null,
  command: null,
  verify: null,
  options: [
    { optionId: 'feed', label: 'Change feed' },
    { optionId: 'position', label: 'Board position' }
  ],
  allowsFreeText: false,
  answerable: true,
  revision: 3,
  reportedAt: '2026-12-09T09:26:00.000Z'
});

const ACTION = item({
  id: 'i-2',
  text: 'Install Node 24 on the build runner',
  category: 'environment',
  blocking: false,
  command: 'nvm install 24',
  reason: null,
  verify: null,
  reportedAt: '2026-12-09T09:50:00.000Z'
});

function view(over: Partial<ActionItemsView> = {}): ActionItemsView {
  return {
    kind: 'human_action_items',
    scope: { kind: 'all', label: 'all projects' },
    filter: 'all',
    counts: { all: 3, blocking: 1, questions: 1 },
    items: [item(), CHOICE, ACTION],
    total: 3,
    offset: 0,
    limit: 25,
    nextOffset: null,
    requestsIncluded: true,
    generatedAt: NOW.toISOString(),
    ...over
  };
}

test('the order is blocking actions, then questions and choices, then the rest, newest first', () => {
  const olderBlocking = item({ id: 'b-old', reportedAt: '2026-12-08T09:00:00.000Z' });
  const newerBlocking = item({ id: 'b-new', reportedAt: '2026-12-09T09:59:00.000Z' });
  const question = {
    ...CHOICE,
    id: 'q-new',
    kind: 'question' as const,
    reportedAt: '2026-12-09T09:58:00.000Z'
  };
  const newestPlain = item({
    id: 'a-new',
    blocking: false,
    reportedAt: '2026-12-09T09:59:30.000Z'
  });
  const sorted = [ACTION, CHOICE, olderBlocking, newestPlain, question, newerBlocking].sort(
    compareActionItems
  );
  assert.deepEqual(
    sorted.map(entry => entry.id),
    ['b-new', 'b-old', 'q-new', 'r-1', 'a-new', 'i-2']
  );
});

test('the render tool is read-only and bound to its widget; the writes are not', () => {
  const byName = new Map(hostedMcpToolDefinitions.map(tool => [tool.name, tool]));
  const render = byName.get('overlord_render_human_action_items');
  assert.ok(render);
  assert.deepEqual(render.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  });
  assert.equal(
    (render._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri,
    'ui://overlord/action-items.html'
  );
  assert.match(render.description, /never resolves anything/);
  for (const name of ['overlord_restore_items', 'overlord_answer_request']) {
    const tool = byName.get(name);
    assert.ok(tool, name);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    });
    assert.equal(tool._meta, undefined, `${name} mounts no widget`);
  }
  assert.deepEqual(byName.get('overlord_answer_request')?.inputSchema.required, [
    'requestId',
    'expectedRevision'
  ]);
});

test('the widget resource is served as an MCP App from the built package', () => {
  const widget = readHostedMcpWidget('ui://overlord/action-items.html', {
    distDirs: [stubWidgetDist()]
  });
  assert.ok(widget);
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual((widget._meta.ui as { csp: unknown }).csp, {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: []
  });
});

test('a text-only client gets the whole list as text, and links come from the web origin', async () => {
  const calls: Array<[string, unknown]> = [];
  const result = await renderHumanActionItems(
    { projectId: 'Clear Comply', filter: 'all', limit: 25 },
    { webBaseUrl: 'https://app.example.test/', now: () => NOW },
    async (subcommand, body) => {
      calls.push([subcommand, body]);
      return { ...view(), responseShapeVersion: 1, capped: false };
    }
  );
  assert.deepEqual(calls, [
    [
      'action-items',
      { flags: { '--project-id': 'Clear Comply', '--filter': 'all', '--limit': '25' } }
    ]
  ]);
  const structured = result.structuredContent as unknown as ActionItemsView & {
    responseShapeVersion?: number;
  };
  assert.equal(structured.responseShapeVersion, undefined);
  assert.equal(
    structured.items[0]!.mission.url,
    'https://app.example.test/projects/p-1/missions/m-1'
  );
  const text = result.text;
  assert.match(
    text,
    /^Overlord: what needs you in all projects \(3 open: 1 blocking, 1 question\)/
  );
  assert.match(text, /\[Blocking\] Run the pending migration on production/);
  assert.match(
    text,
    /database · Clear Comply · cc:412 Wage finding exports · p3ra · reported 1 h ago/
  );
  assert.match(text, /Run: yarn db:migrate/);
  assert.match(text, /\[Choice\] Which source/);
  assert.match(text, /id r-1 · revision 3/);
  assert.match(text, /Options: Change feed \(feed\) \| Board position \(position\)/);
  assert.match(text, /Open: https:\/\/app\.example\.test\/projects\/p-1\/missions\/m-1/);
});

test('the empty and paged views say what they looked at', () => {
  const empty = actionItemsText(
    view({ items: [], total: 0, counts: { all: 0, blocking: 0, questions: 0 } }),
    NOW
  );
  assert.match(empty, /No open actions\. Nothing needs you in all projects right now\./);

  const filtered = actionItemsText(
    view({ filter: 'questions', items: [], total: 0, requestsIncluded: false }),
    NOW
  );
  assert.match(filtered, /Showing questions and choices only\./);
  assert.match(filtered, /not included for a workspace where you cannot read agent requests/);
  assert.match(filtered, /Nothing matches this filter\./);

  const paged = actionItemsText(view({ total: 40, nextOffset: 3 }), NOW);
  assert.match(paged, /Showing 1-3 of 40\. 37 more: call again with offset 3\./);
});

test('an oversized view pages instead of dropping rows silently', () => {
  const big = view({
    items: Array.from({ length: 40 }, (_, index) =>
      item({ id: `i-${index}`, text: 'x'.repeat(4000) })
    ),
    total: 40
  });
  const fitted = fitActionItems(big, 60_000);
  assert.ok(fitted.items.length < 40);
  assert.equal(fitted.nextOffset, fitted.items.length);
});

test('a project name matching twice comes back as a question, not a failure', async () => {
  const result = await renderHumanActionItems(
    { projectId: 'Clear' },
    { webBaseUrl: null },
    async () => ({
      status: 'project_selection_required',
      message: 'More than one project matches "Clear".',
      projects: [{ name: 'Clear Comply', workspaceName: 'Cooperativ' }]
    })
  );
  assert.match(result.text, /More than one project matches/);
  assert.match(result.text, /Clear Comply \(workspace Cooperativ\)/);
});
