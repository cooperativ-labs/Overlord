import {
  type ObjectiveQueueView,
  queueAgentChange,
  type QueueCatalog,
  queueEffortChange,
  type QueueEntry,
  queueEntryHoldText,
  type QueueGroup,
  queueModelChange,
  queueSettingsText
} from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  agentOptions,
  canMove,
  effortOptions,
  lockedText,
  modelOptions,
  movedOrder,
  removeArgs,
  reorderArgs,
  reorderRefusalText,
  rereadArgs,
  savedNote,
  settingsRefusalText,
  updateArgs
} from './model.ts';

// A sample catalog shaped like the workspace catalog; the widget code itself names no model.
const catalog: QueueCatalog = {
  agents: [
    {
      key: 'claude',
      label: 'Claude Code',
      availableByDefault: true,
      models: [
        {
          id: 'big',
          displayName: 'Big',
          reasoningOptions: ['low', 'medium', 'high', 'max'],
          enabled: true
        },
        { id: 'small', displayName: 'Small', reasoningOptions: ['low', 'high'], enabled: true },
        { id: 'flat', displayName: 'Flat', reasoningOptions: [], enabled: true },
        { id: 'old', displayName: 'Old', reasoningOptions: [], enabled: false }
      ],
      defaultModel: 'big',
      defaultReasoningEffort: null,
      reasoningLabel: 'Thinking'
    },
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
    },
    {
      key: 'hidden',
      label: 'Hidden',
      availableByDefault: false,
      models: [],
      defaultModel: null,
      defaultReasoningEffort: null,
      reasoningLabel: 'Thinking'
    }
  ]
};

function entry(key: string, over: Partial<QueueEntry> = {}): QueueEntry {
  return {
    entryId: `entry-${key}`,
    position: 1,
    state: 'waiting',
    blockedReason: null,
    waitingReason: null,
    waitingOnObjectiveDisplayId: null,
    objective: {
      id: `objective-${key}`,
      displayId: `coo:1.${key}`,
      key,
      label: `Objective ${key}`,
      state: 'submitted',
      revision: 7
    },
    mission: { id: 'mission-1', displayId: 'coo:1', title: 'Mission', route: '/m', url: null },
    settings: { agent: 'claude', model: 'big', reasoningEffort: 'high' },
    runSettings: null,
    ...over
  };
}

function group(entries: QueueEntry[]): QueueGroup {
  return {
    queueId: 'queue-1',
    name: 'Default',
    isDefault: true,
    paused: false,
    missionDisplayId: null,
    project: { id: 'project-1', name: 'Overlord', workspaceId: 'ws-1' },
    entries: entries.map((item, index) => ({ ...item, position: index + 1 })),
    canEditSettings: true,
    canManageQueue: true
  };
}

test('an agent change sends that agent’s default model and level and says so', () => {
  const codex = queueAgentChange(catalog, 'codex');
  assert.deepEqual(codex.settings, { agent: 'codex', model: 'sol', reasoningEffort: 'medium' });
  assert.equal(codex.note, 'Model and effort set to the Codex defaults.');

  const claude = queueAgentChange(catalog, 'claude');
  assert.deepEqual(claude.settings, { agent: 'claude', model: 'big', reasoningEffort: null });

  const manual = queueAgentChange(catalog, 'manual');
  assert.deepEqual(manual.settings, { agent: 'manual', model: null, reasoningEffort: null });
});

test('a model change keeps a level the new model has, else resets it and says why', () => {
  const current = { agent: 'claude', model: 'big', reasoningEffort: 'high' };
  const kept = queueModelChange(catalog, current, 'small');
  assert.deepEqual(kept.settings, { agent: 'claude', model: 'small', reasoningEffort: 'high' });
  assert.equal(kept.note, null);

  const reset = queueModelChange(catalog, { ...current, reasoningEffort: 'max' }, 'small');
  assert.deepEqual(reset.settings, { agent: 'claude', model: 'small', reasoningEffort: null });
  assert.equal(reset.note, 'Thinking reset to default: Small has no "max" level.');

  const codex = queueModelChange(
    {
      agents: [
        {
          ...catalog.agents[1]!,
          models: [
            ...catalog.agents[1]!.models,
            { id: 'luna', displayName: 'Luna', reasoningOptions: ['medium'], enabled: true }
          ]
        }
      ]
    },
    { agent: 'codex', model: 'sol', reasoningEffort: 'high' },
    'luna'
  );
  assert.equal(codex.settings.reasoningEffort, 'medium', 'falls back to the agent default level');
});

test('an effort change sends agent and model with it', () => {
  const change = queueEffortChange(
    { agent: 'codex', model: 'sol', reasoningEffort: 'low' },
    'high'
  );
  assert.deepEqual(change.settings, { agent: 'codex', model: 'sol', reasoningEffort: 'high' });
});

test('menus come from the catalog: available agents, enabled models, the model’s levels', () => {
  assert.deepEqual(
    agentOptions(catalog, 'claude').map(option => option.value),
    ['claude', 'codex', 'manual']
  );
  assert.deepEqual(
    agentOptions(catalog, null).map(option => option.value),
    ['', 'claude', 'codex', 'manual'],
    'a row without an agent prompts for one'
  );
  assert.ok(agentOptions(catalog, 'hidden').some(option => option.value === 'hidden'));
  assert.ok(agentOptions(catalog, 'custom').some(option => option.value === 'custom'));

  const models = modelOptions(catalog, { agent: 'claude', model: 'big', reasoningEffort: null });
  assert.deepEqual(
    models.map(option => option.value),
    ['big', 'small', 'flat']
  );
  assert.ok(
    modelOptions(catalog, { agent: 'claude', model: 'old', reasoningEffort: null }).some(
      option => option.value === 'old'
    ),
    'a disabled model the row uses stays visible'
  );

  assert.deepEqual(
    effortOptions(catalog, { agent: 'claude', model: 'small', reasoningEffort: null }).map(
      option => option.value
    ),
    ['', 'low', 'high']
  );
  assert.deepEqual(
    effortOptions(catalog, { agent: 'claude', model: 'flat', reasoningEffort: null }),
    [],
    'a model with no levels disables the thinking menu'
  );
  assert.deepEqual(
    effortOptions(catalog, { agent: 'claude', model: null, reasoningEffort: null }).map(
      option => option.value
    ),
    ['', 'low', 'medium', 'high', 'max'],
    'no model means the agent default model’s levels'
  );
});

test('a settings write sends all three and the row revision', () => {
  const row = entry('a');
  assert.deepEqual(updateArgs(row, { agent: 'codex', model: 'sol', reasoningEffort: 'medium' }), {
    objectiveId: 'objective-a',
    agent: 'codex',
    model: 'sol',
    reasoningEffort: 'medium',
    expectedRevision: 7
  });
  assert.deepEqual(updateArgs(row, { agent: 'manual', model: null, reasoningEffort: null }), {
    objectiveId: 'objective-a',
    agent: 'manual',
    expectedRevision: 7
  });
  assert.throws(() => updateArgs(row, { agent: null, model: null, reasoningEffort: null }));
});

test('reorder swaps neighbours, sends the whole order and never moves a run in flight', () => {
  const queue = group([entry('a', { state: 'running' }), entry('b'), entry('c'), entry('d')]);
  assert.deepEqual(movedOrder(queue, 2, -1), ['coo:1.a', 'coo:1.c', 'coo:1.b', 'coo:1.d']);
  assert.equal(movedOrder(queue, 1, -1), null, 'cannot move above the running entry');
  assert.equal(movedOrder(queue, 0, 1), null, 'the running entry cannot move');
  assert.equal(movedOrder(queue, 3, 1), null, 'off the end');
  assert.equal(canMove(queue, 2, 1), true);
  assert.deepEqual(reorderArgs(queue, ['x']), {
    queue: 'queue-1',
    orderedObjectives: ['x'],
    projectId: 'project-1'
  });
  assert.deepEqual(removeArgs(entry('b')), { objectiveId: 'objective-b', remove: true });
});

test('a stale reorder names the order the server holds', () => {
  const text = reorderRefusalText({
    kind: 'failed',
    message: 'orderedEntryIds must contain every live entry exactly once',
    code: 'invalid_run_queue_order',
    details: { currentOrder: ['coo:1.b', 'coo:1.a'], runningEntryId: null }
  });
  assert.equal(
    text,
    'The queue changed while you were moving it, so nothing moved. Reloaded: coo:1.b, coo:1.a.'
  );
  assert.match(
    reorderRefusalText({
      kind: 'failed',
      message: 'x',
      code: 'run_queue_entry_running',
      details: null
    }),
    /cannot move/
  );
});

test('refusals and timeouts explain what happened', () => {
  assert.match(
    settingsRefusalText(
      { kind: 'failed', message: 'changed', code: 'objective_conflict', details: null },
      'Thinking'
    ),
    /changed since the queue was read/
  );
  assert.match(
    settingsRefusalText(
      {
        kind: 'failed',
        message: 'Choose one of: low, high.',
        code: 'unsupported_reasoning_effort',
        details: null
      },
      'Effort'
    ),
    /effort level is not available/
  );
  assert.match(
    settingsRefusalText(
      { kind: 'unavailable', message: 'x', code: 'write_timeout', details: null },
      'Thinking'
    ),
    /did not answer in time/
  );
  assert.match(
    settingsRefusalText({ kind: 'forbidden', message: 'x', code: null, details: null }, 'Thinking'),
    /cannot change this objective/
  );
});

test('when dispatch wins the race the row says which settings the run uses', () => {
  const saved = { agent: 'codex', model: 'sol', reasoningEffort: 'high' };
  const raced = entry('a', {
    state: 'dispatched',
    settings: saved,
    runSettings: { agent: 'claude', model: 'big', reasoningEffort: 'high' }
  });
  const note = savedNote(catalog, raced, saved, null);
  assert.equal(note.kind, 'race');
  assert.equal(
    note.text,
    'This run had already started with Claude Code · Big · High. Your change is saved for later runs.'
  );
  assert.equal(savedNote(catalog, entry('a', { settings: saved }), saved, null).kind, 'saved');
  assert.equal(
    lockedText(catalog, entry('a', { state: 'running', runSettings: saved })),
    'Running now with Codex · Sol · High. Settings are fixed for a run in flight.'
  );
});

test('holds, settings text and the re-read scope', () => {
  assert.equal(
    queueEntryHoldText(entry('a', { state: 'blocked', blockedReason: 'no_agent' })),
    'Blocked: no agent. Choose one to let this run.'
  );
  assert.equal(
    queueEntryHoldText(
      entry('a', { waitingReason: 'mission_busy', waitingOnObjectiveDisplayId: 'coo:1.z' })
    ),
    'Waiting for coo:1.z to finish.'
  );
  assert.equal(
    queueSettingsText(catalog, { agent: null, model: null, reasoningEffort: null }),
    'no agent'
  );
  const view = { scope: { kind: 'project', label: 'Overlord', projectId: 'p1' } } as Pick<
    ObjectiveQueueView,
    'scope'
  >;
  assert.deepEqual(rereadArgs(view), { projectId: 'p1' });
  assert.deepEqual(rereadArgs({ scope: { kind: 'all', label: 'all projects' } }), {});
});
