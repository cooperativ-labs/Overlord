import {
  useAddProjectTime,
  useDeleteProjectTime,
  useStartProjectTimer,
  useStopProjectTimer,
  useUpdateProjectTime
} from '@/lib/queries';

import { useProjectTimerControls } from './ProjectTimerButtons.tsx';
import { TimerPopover, type TimerScope } from './TimerPopover.tsx';

const hooks: TimerScope['hooks'] = {
  useAddTime: useAddProjectTime,
  useDeleteTime: useDeleteProjectTime,
  useUpdateTime: useUpdateProjectTime,
  useStartTimer: useStartProjectTimer,
  useStopTimer: useStopProjectTimer,
  useTimerControls: useProjectTimerControls
};

/** Popover entrypoint for project-level `general` time tracking. */
export function ProjectTimerPopover({ projectId }: { projectId: string }) {
  return (
    <TimerPopover
      scope={{
        id: projectId,
        triggerLabel: 'Project time tracking',
        title: 'Project time (general)',
        align: 'start',
        unlinkedHint: (
          <>
            Link this project to an Everhour project in{' '}
            <strong>Project settings → Integrations</strong> to track general project time.
          </>
        ),
        hooks
      }}
    />
  );
}
