export const DEFERRED_WORK_CUE = 'Optional: suggest follow-up beyond the current objective.';

export const DEFERRED_WORK_CHANGE_RULE =
  'In change, state the observed problem, its concrete consequence or why it matters, and the specific change to make.';

export const DEFERRED_WORK_EXAMPLE = {
  title: 'Advance the fake clock before the second retry',
  change:
    'The retry test waits on real time and fails intermittently in CI. Advance the fake clock between retry attempts.',
  location: 'backend/sync-worker.test.ts, retries after a 503',
  doneWhen: 'The test passes with the fake clock driving both retries.'
};

export const DEFERRED_WORK_GUIDANCE =
  `${DEFERRED_WORK_CUE} Omit work needed to finish this objective, work already planned, and human rollout steps (use humanActions). ` +
  'The operator can add a suggestion to this mission or create a new mission. Write it so a new agent can act without the originating transcript. ' +
  'Use an imperative title (80 characters), a precise file, function, component, or command in location (200), and an observable result in doneWhen (200). ' +
  `${DEFERRED_WORK_CHANGE_RULE} The change field allows 400 characters. Use an empty array on delivery when nothing qualifies.`;

export const DEFERRED_WORK_EXAMPLE_TEXT = `Example: ${JSON.stringify(DEFERRED_WORK_EXAMPLE)}`;
