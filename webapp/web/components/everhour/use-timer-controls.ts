import type { useMissionEverhour, useStartMissionTimer, useStopMissionTimer } from '@/lib/queries';
import { useEverhourIntegration } from '@/lib/queries';

import { useLiveSeconds } from '../../lib/everhour.ts';

type TimerHooks<Query> = {
  useTimer: (id: string, options: { enabled: boolean; poll?: boolean }) => Query;
  useStart: (id: string) => Pick<ReturnType<typeof useStartMissionTimer>, 'isPending'> & {
    mutate: () => void;
  };
  useStop: (id: string) => Pick<ReturnType<typeof useStopMissionTimer>, 'isPending'> & {
    mutate: () => void;
  };
};

type TimerQuery = Pick<ReturnType<typeof useMissionEverhour>, 'dataUpdatedAt'> & {
  data?: { runningTimer?: { durationSeconds?: number | null } | null } | null;
};

/**
 * Builds the shared timer state + start/stop hook for one kind of Everhour target. The hook
 * returns `connected: false` when the acting user has not connected Everhour, so callers can
 * render nothing. `liveSeconds` ticks locally while the timer runs.
 */
export function createTimerControlsHook<Query extends TimerQuery>({
  useTimer,
  useStart,
  useStop
}: TimerHooks<Query>) {
  return function useTimerControls(id: string, options: { poll?: boolean } = {}) {
    const integration = useEverhourIntegration();
    const connected = integration.data?.connected ?? false;
    const everhour = useTimer(id, { enabled: connected, poll: options.poll });
    const start = useStart(id);
    const stop = useStop(id);

    const running = Boolean(everhour.data?.runningTimer);
    const baseSeconds = everhour.data?.runningTimer?.durationSeconds ?? 0;
    const liveSeconds = useLiveSeconds(baseSeconds, everhour.dataUpdatedAt, running);
    const busy = start.isPending || stop.isPending;

    const toggle = () => {
      if (busy) return;
      if (running) stop.mutate();
      else start.mutate();
    };

    return {
      connected,
      running,
      liveSeconds,
      busy,
      toggle,
      state: everhour.data as Query['data'],
      dataUpdatedAt: everhour.dataUpdatedAt
    };
  };
}
