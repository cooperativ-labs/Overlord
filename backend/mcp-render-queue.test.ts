import type { ObjectiveQueueView, QueueEntry } from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fitObjectiveQueue,
  objectiveQueueText,
  renderObjectiveQueue
} from '../mcp/render-queue.ts';
import { hostedMcpToolDefinitions } from '../mcp/tool-catalog.ts';
import { readHostedMcpWidget } from '../mcp/widgets.ts';

import { stubWidgetDist } from './mcp-widget-fixture.ts';

/** The MCP Objective Queue render tool (ADR 0132). */

function entry(key: string, over: Partial<QueueEntry> = {}): QueueEntry {
  return {
    entryId: `e-${key}`,
    position: 1,
    state: 'waiting',
    blockedReason: null,
    waitingReason: null,
    waitingOnObjectiveDisplayId: null,
    objective: {
      id: `o-${key}`,
      displayId: `cc:412.${key}`,
      key,
      label: `Objective ${key}`,
      state: 'submitted',
      revision: 4
    },
    mission: {
      id: 'm-1',
      displayId: 'cc:412',
      title: 'Wage finding exports',
      route: '/projects/p-1/missions/m-1',
      url: null
    },
    settings: { agent: 'codex', model: 'sol', reasoningEffort: 'medium' },
    runSettings: null,
    ...over
  };
}

function view(entries: QueueEntry[]): ObjectiveQueueView {
  return {
    kind: 'objective_queue',
    scope: { kind: 'project', label: 'Clear Comply', projectId: 'p-1' },
    queues: [
      {
        queueId: 'q-1',
        name: 'Default queue',
        isDefault: true,
        paused: false,
        missionDisplayId: null,
        project: { id: 'p-1', name: 'Clear Comply', workspaceId: 'w-1' },
        entries,
        canEditSettings: true,
        canManageQueue: true
      }
    ],
    catalogs: {
      'w-1': {
        agents: [
          {
            key: 'codex',
            label: 'Codex',
            availableByDefault: true,
            models: [
              {
                id: 'sol',
                displayName: 'Sol',
                reasoningOptions: ['low', 'medium', 'high'],
                enabled: true
              }
            ],
            defaultModel: 'sol',
            defaultReasoningEffort: 'medium',
            reasoningLabel: 'Effort'
          }
        ]
      }
    },
    total: entries.length,
    truncated: false,
    generatedAt: '2026-12-09T10:00:00.000Z'
  };
}

test('overlord_render_queue is read-only and mounts the objective queue widget', () => {
  const tool = hostedMcpToolDefinitions.find(
    candidate => candidate.name === 'overlord_render_queue'
  );
  assert.ok(tool);
  assert.deepEqual(tool._meta?.ui, { resourceUri: 'ui://overlord/objective-queue.html' });
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.destructiveHint, false);
  assert.match(tool.description, /set everything to high thinking/);
  assert.match(tool.description, /Only change settings or order when the person explicitly asks/);

  const widget = readHostedMcpWidget('ui://overlord/objective-queue.html', {
    distDirs: [stubWidgetDist()]
  });
  assert.ok(widget);
  assert.equal(widget.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(widget._meta, {
    ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] }, prefersBorder: true }
  });

  const update = hostedMcpToolDefinitions.find(
    candidate => candidate.name === 'overlord_update_objective'
  );
  assert.ok(
    (update?.inputSchema.properties as Record<string, unknown> | undefined)?.expectedRevision
  );
});

test('the text fallback is the whole queue: order, settings, run settings, holds and the catalog', () => {
  const text = objectiveQueueText(
    view([
      entry('a', {
        state: 'running',
        runSettings: { agent: 'codex', model: 'sol', reasoningEffort: 'low' }
      }),
      entry('b', {
        position: 2,
        state: 'blocked',
        blockedReason: 'no_agent',
        settings: { agent: null, model: null, reasoningEffort: null }
      })
    ])
  );
  assert.match(text, /^Overlord: objective queue for Clear Comply \(2 entries\)/);
  assert.match(text, /Default queue \(default\) · Active · 2 entries/);
  assert.match(text, /1\. Objective a \[running\]/);
  assert.match(text, /Settings: Codex · Sol · Medium · revision 4/);
  assert.match(text, /This run uses: Codex · Sol · Low \(fixed while it runs\)/);
  assert.match(text, /2\. Objective b \[blocked\]/);
  assert.match(text, /Blocked: no agent\. Choose one to let this run\./);
  assert.match(
    text,
    /codex \(Codex\): default model sol, default effort medium; models sol \(effort: low, medium, high\)/
  );
  assert.match(text, /overlord_update_objective/);

  const empty = objectiveQueueText({ ...view([]), queues: [] });
  assert.match(empty, /Nothing is queued in Clear Comply\./);
});

test('the view is trimmed under the size budget and says so', () => {
  const many = view(
    Array.from({ length: 40 }, (_, index) => entry(`k${index}`, { position: index + 1 }))
  );
  const fitted = fitObjectiveQueue(many, 6000);
  assert.equal(fitted.truncated, true);
  assert.ok(JSON.stringify(fitted).length <= 6000);
  assert.ok(fitted.queues[0]!.entries.length < 40);
  assert.equal(fitObjectiveQueue(many).truncated, false);
});

test('the render tool reads Protocol objective-queue and adds absolute mission links', async () => {
  const calls: Array<{ subcommand: string; flags: unknown }> = [];
  const result = await renderObjectiveQueue(
    { projectId: 'Clear Comply' },
    { webBaseUrl: 'https://overlord.example/' },
    async (subcommand, body) => {
      calls.push({ subcommand, flags: body.flags });
      return { responseShapeVersion: 1, ...view([entry('a')]) };
    }
  );
  assert.deepEqual(calls, [
    { subcommand: 'objective-queue', flags: { '--project-id': 'Clear Comply' } }
  ]);
  const structured = result.structuredContent as unknown as ObjectiveQueueView;
  assert.equal('responseShapeVersion' in structured, false);
  assert.equal(
    structured.queues[0]!.entries[0]!.mission.url,
    'https://overlord.example/projects/p-1/missions/m-1'
  );

  const selection = await renderObjectiveQueue(
    { projectId: 'Ops' },
    { webBaseUrl: null },
    async () => ({
      status: 'project_selection_required',
      message: 'More than one project matches "Ops".',
      projects: [{ name: 'Ops', workspaceName: 'Acme' }]
    })
  );
  assert.match(selection.text, /More than one project matches/);
});
