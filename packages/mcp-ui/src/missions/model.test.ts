import type {
  MissionCard,
  MissionCardObjective,
  ProjectMissionSection,
  ProjectMissionsView
} from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  cardActions,
  excludedText,
  mergeSectionPage,
  progressLabel,
  progressSegments,
  sectionCount
} from './model.ts';

function objective(over: Partial<MissionCardObjective> = {}): MissionCardObjective {
  return {
    id: over.id ?? `o-${Math.random()}`,
    displayId: 'coo:1.a',
    key: 'a',
    label: 'Objective',
    state: 'draft',
    position: 0,
    agent: 'claude',
    model: null,
    reasoningEffort: null,
    openQuestions: 0,
    queue: null,
    startedAt: null,
    completedAt: null,
    ...over
  };
}

function card(over: Partial<MissionCard> = {}): MissionCard {
  const objectives = over.objectives ?? [];
  return {
    id: over.id ?? 'm1',
    displayId: 'coo:1',
    title: 'Mission',
    projectId: 'p',
    workspaceId: 'w',
    status: { id: 's', name: 'In Progress', type: 'execute' },
    boardPosition: 0,
    statusEnteredAt: null,
    updatedAt: '2026-12-09T00:00:00.000Z',
    progress: {
      completed: objectives.filter(entry => entry.state === 'complete').length,
      total: objectives.length
    },
    context: { kind: 'idle', objectiveKey: null, objectiveLabel: null, agent: null, since: null },
    forYou: 0,
    openHumanActions: 0,
    openQuestions: 0,
    route: '/projects/p/missions/m1',
    url: null,
    ...over,
    objectives
  };
}

test('progress has one segment per objective, from objective states', () => {
  const objectives = [
    objective({ state: 'complete' }),
    objective({ state: 'executing' }),
    objective({ state: 'submitted', openQuestions: 1 }),
    objective({ state: 'draft' })
  ];
  assert.deepEqual(progressSegments(objectives), ['done', 'run', 'wait', 'todo']);
  assert.equal(progressLabel(card({ objectives })), '1 of 4 objectives complete, 1 in progress');
});

test('actions apply only where they fit', () => {
  const review = card({
    status: { id: 's', name: 'Review', type: 'review' },
    objectives: [objective({ state: 'complete' })]
  });
  assert.deepEqual(
    cardActions(review).map(action => action.kind),
    ['review']
  );

  const idle = card({ objectives: [objective({ state: 'complete' }), objective({ key: 'b' })] });
  const [launch] = cardActions(idle);
  assert.equal(launch?.kind, 'launch');
  assert.equal(launch?.label, 'Launch next objective');

  const running = card({ objectives: [objective({ state: 'executing' }), objective()] });
  assert.deepEqual(cardActions(running), []);

  const queued = card({ objectives: [objective({ queue: { state: 'waiting', position: 1 } })] });
  assert.deepEqual(cardActions(queued), []);

  const manual = card({ objectives: [objective({ agent: 'manual' })] });
  assert.deepEqual(cardActions(manual), []);

  const first = card({ objectives: [objective()] });
  assert.equal(cardActions(first)[0]?.label, 'Launch first objective');
});

function section(over: Partial<ProjectMissionSection>): ProjectMissionSection {
  return {
    key: 'review',
    statusNames: ['In Review'],
    total: 0,
    offset: 0,
    missions: [],
    nextOffset: null,
    order: 'Most recently entered first',
    ...over
  };
}

test('section counts say when part of a section is shown', () => {
  const missions = [card({ id: 'a' }), card({ id: 'b' })];
  assert.equal(sectionCount(section({ total: 8, missions, nextOffset: 2 })), '2 of 8');
  assert.equal(sectionCount(section({ total: 2, missions })), '2');
});

test('a section page appends without repeating cards', () => {
  const view: ProjectMissionsView = {
    kind: 'project_missions',
    project: { id: 'p', name: 'P', workspaceId: 'w', route: '/projects/p', url: null },
    sections: [
      section({ total: 3, missions: [card({ id: 'a' }), card({ id: 'b' })], nextOffset: 2 }),
      section({ key: 'execute', total: 0 })
    ],
    excluded: [],
    generatedAt: ''
  };
  const page: ProjectMissionsView = {
    ...view,
    sections: [
      section({
        total: 3,
        offset: 2,
        missions: [card({ id: 'b' }), card({ id: 'c' })],
        nextOffset: null
      })
    ]
  };
  const merged = mergeSectionPage(view, page);
  assert.deepEqual(
    merged.sections[0]?.missions.map(entry => entry.id),
    ['a', 'b', 'c']
  );
  assert.equal(merged.sections[0]?.nextOffset, null);
  assert.equal(merged.sections[1], view.sections[1]);
});

test('the footer names what the view leaves out', () => {
  assert.equal(excludedText([]), null);
  assert.equal(
    excludedText([
      { type: 'draft', statusNames: ['Backlog'], total: 4 },
      { type: 'complete', statusNames: ['Done'], total: 20 },
      { type: 'blocked', statusNames: ['Blocked'], total: 0 },
      { type: 'cancelled', statusNames: ['Cancelled'], total: 1 }
    ]),
    'Backlog (4), Done (20) and Cancelled (1) are left out here by default. Ask for them, or open the board.'
  );
});
