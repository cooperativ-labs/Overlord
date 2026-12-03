import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { DueDatePickerButton } from './DueDatePickerButton.tsx';

afterEach(() => cleanup());

function renderButton(value: string | null) {
  const calls: Array<string | null> = [];
  render(
    <DueDatePickerButton
      value={value}
      onChange={next => {
        calls.push(next);
      }}
    />
  );
  return calls;
}

describe('DueDatePickerButton', () => {
  it('saves a picked date without a Save button', async () => {
    const calls = renderButton(null);
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }));
    const input = await screen.findByLabelText('Due date');
    assert.equal(screen.queryByRole('button', { name: /Save/ }), null);
    fireEvent.change(input, { target: { value: '2027-03-04' } });

    await waitFor(() => assert.equal(calls.length, 1));
    assert.ok(calls[0]?.startsWith('2027-03-0'));
  });

  it('skips partial years while a date is typed', async () => {
    const calls = renderButton(null);
    fireEvent.click(screen.getByRole('button', { name: 'Set due date' }));
    const input = await screen.findByLabelText('Due date');
    fireEvent.change(input, { target: { value: '0002-03-04' } });
    fireEvent.change(input, { target: { value: '0020-03-04' } });
    fireEvent.change(input, { target: { value: '2027-03-04' } });

    await waitFor(() => assert.equal(calls.length, 1));
    assert.ok(calls[0]?.startsWith('2027-03-0'));
  });

  it('does not clear a saved date when the field is emptied mid-edit', async () => {
    const calls = renderButton('2026-11-02T09:00:00.000Z');
    fireEvent.click(screen.getByRole('button', { name: /Nov/ }));
    const input = await screen.findByLabelText('Due date');
    fireEvent.change(input, { target: { value: '' } });
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(calls.length, 0);

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => assert.deepEqual(calls, [null]));
  });
});
