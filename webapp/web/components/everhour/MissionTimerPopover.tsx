import {
  useAddMissionTime,
  useDeleteMissionTime,
  useStartMissionTimer,
  useStopMissionTimer,
  useUpdateMissionTime
} from '@/lib/queries';

import { useMissionTimerControls } from './MissionTimerButtons.tsx';
import { TimerPopover, type TimerScope } from './TimerPopover.tsx';

const hooks: TimerScope['hooks'] = {
  useAddTime: useAddMissionTime,
  useDeleteTime: useDeleteMissionTime,
  useUpdateTime: useUpdateMissionTime,
  useStartTimer: useStartMissionTimer,
  useStopTimer: useStopMissionTimer,
  useTimerControls: useMissionTimerControls
};

/** Popover entrypoint for mission time tracking. */
export function MissionTimerPopover({ missionId }: { missionId: string }) {
  return (
    <TimerPopover
      scope={{
        id: missionId,
        triggerLabel: 'Mission time tracking',
        title: 'Time tracking',
        align: 'end',
        unlinkedHint: (
          <>
            Link this project to an Everhour project in <strong>Project settings → General</strong>{' '}
            to track time on its missions.
          </>
        ),
        hooks
      }}
    />
  );
}
