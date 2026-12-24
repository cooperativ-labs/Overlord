import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { DesktopUpdatesPage } from './DesktopUpdatesPage.tsx';

afterEach(() => {
  cleanup();
  delete window.overlord;
});

const CLI_HEADING = 'Command-line tool (ovld)';

function installBridge(status: Partial<CliUpdateStatus>, onUpdate = () => {}) {
  const full = {
    state: 'idle',
    currentVersion: null,
    latestVersion: null,
    updateAvailable: false,
    message: null,
    updateCommand: 'ovld update',
    ...status
  } as CliUpdateStatus;
  window.overlord = {
    isDesktop: true,
    cliUpdates: {
      getStatus: async () => full,
      check: async () => full,
      update: async () => {
        onUpdate();
        return full;
      },
      onStatus: () => () => {}
    }
  } as unknown as OverlordDesktopBridge;
}

test('a browser shows no CLI card', () => {
  render(<DesktopUpdatesPage />);
  assert.equal(screen.queryByText(CLI_HEADING), null);
});

test('a shell that does not report its CLI shows no CLI card', async () => {
  installBridge({ message: 'old shell' });
  render(<DesktopUpdatesPage />);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(screen.queryByText(CLI_HEADING), null);
});

test('the installed CLI shows its source, version and path, and can be updated', async () => {
  let updates = 0;
  installBridge(
    {
      state: 'available',
      updateAvailable: true,
      cli: { source: 'installed', path: '/opt/homebrew/bin/ovld', version: '1.2.3', note: null }
    },
    () => updates++
  );
  render(<DesktopUpdatesPage />);
  await waitFor(() => assert.ok(screen.getByText('Installed · v1.2.3')));
  assert.ok(screen.getByText('/opt/homebrew/bin/ovld'));
  fireEvent.click(screen.getByRole('button', { name: 'Update CLI' }));
  assert.equal(updates, 1);
});

test('the bundled CLI offers no update and says why an install was passed over', async () => {
  installBridge({
    state: 'unsupported',
    cli: { source: 'bundled', path: '/app/ovld.mjs', version: '9.0.0', note: 'It did not run.' }
  });
  render(<DesktopUpdatesPage />);
  await waitFor(() => assert.ok(screen.getByText('Bundled with the app · v9.0.0')));
  assert.ok(screen.getByText('It did not run.'));
  assert.equal(screen.queryByRole('button', { name: 'Update CLI' }), null);
});
