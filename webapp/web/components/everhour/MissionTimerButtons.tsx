import { useMissionEverhour, useStartMissionTimer, useStopMissionTimer } from '@/lib/queries';

import { createTimerControlsHook } from './use-timer-controls.ts';

/** Timer state + start/stop control for one mission. */
export const useMissionTimerControls = createTimerControlsHook({
  useTimer: useMissionEverhour,
  useStart: useStartMissionTimer,
  useStop: useStopMissionTimer
});
