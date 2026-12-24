import { useProjectEverhour, useStartProjectTimer, useStopProjectTimer } from '@/lib/queries';

import { createTimerControlsHook } from './use-timer-controls.ts';

/** Timer state + start/stop control for one project's Everhour `general` task. */
export const useProjectTimerControls = createTimerControlsHook({
  useTimer: useProjectEverhour,
  useStart: useStartProjectTimer,
  useStop: useStopProjectTimer
});
