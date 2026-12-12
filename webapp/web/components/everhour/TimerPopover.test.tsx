import { cleanup, render } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';

import { TimerPopover, type TimerScope } from './TimerPopover.tsx';

afterEach(cleanup);

function scope(connected: boolean, running: boolean): TimerScope {
  const mutation = () => ({ isPending: false, mutate: () => {}, mutateAsync: async () => {} });
  return {
    id: 'x1',
    triggerLabel: 'Widget time tracking',
    title: 'Widget time',
    align: 'start',
    unlinkedHint: 'hint',
    hooks: {
      useAddTime: mutation,
      useDeleteTime: mutation,
      useUpdateTime: mutation,
      useStartTimer: mutation,
      useStopTimer: mutation,
      useTimerControls: () => ({
        connected,
        running,
        liveSeconds: 65,
        state: undefined,
        dataUpdatedAt: 0
      })
    } as unknown as TimerScope['hooks']
  };
}

it('renders nothing when Everhour is not connected', () => {
  const { container } = render(<TimerPopover scope={scope(false, false)} />);
  assert.equal(container.innerHTML, '');
});

it('shows the scope label and an idle "Time" trigger', () => {
  const { getByLabelText } = render(<TimerPopover scope={scope(true, false)} />);
  const trigger = getByLabelText('Widget time tracking');
  assert.equal(trigger.textContent, 'Time');
});

it('shows a live clock while running', () => {
  const { getByLabelText } = render(<TimerPopover scope={scope(true, true)} />);
  assert.match(getByLabelText('Widget time tracking').textContent ?? '', /\d+:\d{2}/);
});
