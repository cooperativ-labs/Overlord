import type { MissionCard, ProjectMissionsView } from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fitProjectMissions,
  renderMissionCards,
  renderProjectMissions
} from '../mcp/render-missions.ts';
import { hostedMcpToolDefinitions } from '../mcp/tool-catalog.ts';

/** The MCP mission render tools (ADR 0130), against a stand-in Protocol runner. */

const NOW = new Date('2026-12-09T10:00:00.000Z');

function card(over: Partial<MissionCard> = {}): MissionCard {
  return {
    id: 'm-1',
    displayId: 'coo:1469',
    title: 'Interactive Overlord MCP Apps',
    projectId: 'p-1',
    workspaceId: 'w-1',
    status: { id: 's-review', name: 'In Review', type: 'review' },
    boardPosition: 0,
    statusEnteredAt: '2026-12-09T09:48:00.000Z',
    updatedAt: '2026-12-09T09:48:00.000Z',
    progress: { completed: 3, total: 5 },
    context: {
      kind: 'waiting_on_you',
      objectiveKey: 'k7xm',
      objectiveLabel: 'Pick the review order',
      agent: 'claude',
      since: null
    },
    forYou: 2,
    openHumanActions: 1,
    openQuestions: 1,
    route: '/projects/p-1/missions/m-1',
    url: null,
    objectives: [
      {
        id: 'o-1',
        displayId: 'coo:1469.k7xm',
        key: 'k7xm',
        label: 'Pick the review order',
        state: 'executing',
        position: 0,
        agent: 'claude',
        model: 'opus-5.5',
        reasoningEffort: 'high',
        openQuestions: 1,
        queue: null,
        startedAt: null,
        completedAt: null
      }
    ],
    ...over
  };
}

function projectView(): ProjectMissionsView {
  return {
    kind: 'project_missions',
    project: { id: 'p-1', name: 'Overlord', workspaceId: 'w-1', route: '/projects/p-1', url: null },
    sections: [
      {
        key: 'review',
        statusNames: ['In Review'],
        total: 8,
        offset: 0,
        missions: [card()],
        nextOffset: 5,
        order: 'Most recently entered first'
      },
      {
        key: 'execute',
        statusNames: ['In Progress'],
        total: 0,
        offset: 0,
        missions: [],
        nextOffset: null,
        order: 'Board order'
      },
      {
        key: 'next',
        statusNames: ['Next Up'],
        total: 0,
        offset: 0,
        missions: [],
        nextOffset: null,
        order: 'Board order'
      }
    ],
    excluded: [{ type: 'complete', statusNames: ['Done'], total: 12 }],
    generatedAt: NOW.toISOString()
  };
}

test('the render tools are read-only and bound to their widgets; data tools draw nothing', () => {
  const byName = new Map(hostedMcpToolDefinitions.map(tool => [tool.name, tool]));
  const cards = byName.get('overlord_render_mission_cards');
  const project = byName.get('overlord_render_project_missions');
  assert.ok(cards && project);
  for (const [tool, uri] of [
    [cards, 'ui://overlord/mission-cards.html'],
    [project, 'ui://overlord/project-missions.html']
  ] as const) {
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal((tool._meta as { ui?: { resourceUri?: string } }).ui?.resourceUri, uri);
    assert.match(tool.description, /overlord_resolve_project/);
    assert.match(tool.description, /overlord_search_missions/);
  }
  for (const name of ['overlord_search_missions', 'overlord_load_mission_context']) {
    assert.equal(byName.get(name)?._meta, undefined, `${name} mounts no widget`);
  }
});

test('project missions return text for a text-only client and links from the web origin', async () => {
  const calls: Array<[string, unknown]> = [];
  const result = await renderProjectMissions(
    { projectId: 'Overlord' },
    { webBaseUrl: 'https://app.example.test/', now: () => NOW },
    async (subcommand, body) => {
      calls.push([subcommand, body]);
      return projectView();
    }
  );
  assert.deepEqual(calls, [['project-missions', { flags: { '--project-id': 'Overlord' } }]]);
  const view = result.structuredContent as unknown as ProjectMissionsView;
  assert.equal(view.project.url, 'https://app.example.test/projects/p-1');
  assert.equal(
    view.sections[0]!.missions[0]!.url,
    'https://app.example.test/projects/p-1/missions/m-1'
  );
  const lines = result.text.split('\n');
  assert.equal(lines[0], 'Overlord: Overlord missions (8 in view)');
  assert.ok(lines.includes('In Review (1-1 of 8, most recently entered first)'));
  assert.ok(result.text.includes('coo:1469  Interactive Overlord MCP Apps  [In Review]  3/5'));
  assert.ok(result.text.includes('2 for you'));
  assert.ok(result.text.includes('Waiting on you: Pick the review order'));
  assert.ok(result.text.includes('section "review" and offset 5'));
  assert.ok(result.text.includes('Left out by default: Done (12).'));
  assert.ok(result.text.endsWith('Open: https://app.example.test/projects/p-1'));
});

test('project missions refuse an offset without a section', async () => {
  await assert.rejects(
    renderProjectMissions({ projectId: 'p', offset: 5 }, { webBaseUrl: null }, async () => ({})),
    /offset requires section/
  );
});

test('a project selection answer passes through as text and content', async () => {
  const selection = {
    status: 'project_selection_required',
    message: 'Two projects are named Overlord.',
    projects: [
      { id: 'a', name: 'Overlord', workspaceName: 'Cooperativ' },
      { id: 'b', name: 'Overlord', workspaceName: 'Personal' }
    ]
  };
  const result = await renderProjectMissions(
    { projectId: 'Overlord' },
    { webBaseUrl: null },
    async () => selection
  );
  assert.deepEqual(result.structuredContent, selection);
  assert.match(result.text, /Two projects are named Overlord/);
  assert.match(result.text, /Personal/);
});

test('the size budget pages the largest section instead of dropping missions', () => {
  const view = projectView();
  const many = Array.from({ length: 40 }, (_, index) =>
    card({ id: `m-${index}`, displayId: `coo:${index}`, title: 'x'.repeat(400) })
  );
  view.sections[0] = { ...view.sections[0]!, total: 40, missions: many, nextOffset: null };
  const fitted = fitProjectMissions(view, 20_000);
  assert.ok(JSON.stringify(fitted).length <= 20_000);
  const review = fitted.sections[0]!;
  assert.ok(review.missions.length < 40);
  assert.equal(review.nextOffset, review.missions.length);
  assert.equal(review.total, 40);
});

test('mission cards are one batched read that keeps order and names the ones that failed', async () => {
  const calls: Array<[string, unknown]> = [];
  const result = await renderMissionCards(
    { missionIds: ['coo:1', 'coo:2', 'coo:1', 'coo:3'] },
    { webBaseUrl: 'https://app.example.test', now: () => NOW },
    async (subcommand, body) => {
      calls.push([subcommand, body]);
      return {
        kind: 'mission_cards',
        source: 'ids',
        query: null,
        totalMatched: null,
        generatedAt: NOW.toISOString(),
        cards: ['coo:1', 'coo:3'].map(ref => card({ id: ref, displayId: ref })),
        missing: [{ ref: 'coo:2', reason: 'Mission not found: coo:2' }]
      };
    }
  );
  assert.deepEqual(calls, [
    [
      'mission-cards',
      { flags: { '--view': 'cards', '--mission-ids-json': '["coo:1","coo:2","coo:3"]' } }
    ]
  ]);
  const content = result.structuredContent as {
    cards: MissionCard[];
    missing: Array<{ ref: string; reason: string }>;
  };
  assert.deepEqual(
    content.cards.map(entry => entry.id),
    ['coo:1', 'coo:3']
  );
  assert.equal(content.cards[0]!.url, 'https://app.example.test/projects/p-1/missions/m-1');
  assert.deepEqual(content.missing, [{ ref: 'coo:2', reason: 'Mission not found: coo:2' }]);
  const { generatedAt, ...payload } = result.structuredContent;
  assert.ok(typeof generatedAt === 'string' && !Number.isNaN(Date.parse(generatedAt)));
  assert.deepEqual(payload, {
    kind: 'mission_cards',
    source: 'ids',
    query: null,
    cards: ['coo:1', 'coo:3'].map(ref =>
      card({
        id: ref,
        displayId: ref,
        url: 'https://app.example.test/projects/p-1/missions/m-1'
      })
    ),
    missing: [{ ref: 'coo:2', reason: 'Mission not found: coo:2' }],
    totalMatched: null
  });
  assert.match(result.text, /Not shown:\n {2}coo:2: Mission not found: coo:2/);
  assert.match(result.text, /k7xm {2}executing {2}Pick the review order/);
});

test('mission cards from a query show what search ranks highest', async () => {
  const result = await renderMissionCards(
    { query: 'payroll', status: 'execute,review', limit: 2 },
    { webBaseUrl: null, now: () => NOW },
    async (subcommand, body) => {
      assert.equal(subcommand, 'mission-cards');
      assert.deepEqual(body.flags, {
        '--view': 'cards',
        '--query': 'payroll',
        '--status': 'execute,review',
        '--limit': '2'
      });
      return {
        kind: 'mission_cards',
        source: 'search',
        query: 'payroll',
        totalMatched: 9,
        generatedAt: NOW.toISOString(),
        cards: ['a', 'b'].map(id => card({ id })),
        missing: []
      };
    }
  );
  const content = result.structuredContent as { cards: MissionCard[]; totalMatched: number };
  assert.deepEqual(
    content.cards.map(entry => entry.id),
    ['a', 'b']
  );
  assert.equal(content.totalMatched, 9);
  const { generatedAt, ...payload } = result.structuredContent;
  assert.ok(typeof generatedAt === 'string' && !Number.isNaN(Date.parse(generatedAt)));
  assert.deepEqual(payload, {
    kind: 'mission_cards',
    source: 'search',
    query: 'payroll',
    cards: ['a', 'b'].map(id => card({ id })),
    missing: [],
    totalMatched: 9
  });
  assert.match(result.text, /^Overlord: 2 missions for "payroll" \(9 matched\)/);
  await assert.rejects(
    renderMissionCards({ missionIds: ['a'], query: 'x' }, { webBaseUrl: null }, async () => ({})),
    /not both/
  );
});

test('a query that finds nothing renders an empty cards view', async () => {
  const seen: string[] = [];
  const result = await renderMissionCards(
    { query: 'nothing' },
    { webBaseUrl: null, now: () => NOW },
    async subcommand => {
      seen.push(subcommand);
      return {
        kind: 'mission_cards',
        source: 'search',
        query: 'nothing',
        cards: [],
        missing: [],
        totalMatched: 0,
        generatedAt: NOW.toISOString()
      };
    }
  );
  assert.deepEqual(seen, ['mission-cards']);
  assert.match(result.text, /No missions to show\./);
});
