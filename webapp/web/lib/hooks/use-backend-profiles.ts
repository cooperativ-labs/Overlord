import { useCallback, useEffect, useState } from 'react';

import { DEFAULT_CLOUD_BACKEND_URL } from '../backend-defaults.ts';
import { getDesktopBridge } from '../desktop-chrome.ts';
import { errorMessage } from '../error-message.ts';

export type BackendProfileRow = {
  id: string;
  label: string;
  mode: 'local' | 'remote';
  backendUrl: string;
};

/**
 * State and actions for choosing a desktop backend profile: list, switch and
 * add. Shared by the sign-in panel and the Backend settings page.
 *
 * `afterAdd` is where they differ: the sign-in panel switches straight to the
 * new backend (`'switch'`), the settings page stays put and reloads the list
 * (`'refresh'`).
 */
export function useBackendProfiles({ afterAdd }: { afterAdd: 'switch' | 'refresh' }) {
  const bridge = getDesktopBridge();
  const [profiles, setProfiles] = useState<BackendProfileRow[]>([]);
  const [activeId, setActiveId] = useState<string>('local');
  const [activeUrl, setActiveUrl] = useState('');
  const [label, setLabel] = useState('Overlord Cloud');
  const [backendUrl, setBackendUrl] = useState(DEFAULT_CLOUD_BACKEND_URL);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!bridge) return;
    const [listed, active] = await Promise.all([bridge.listBackends(), bridge.getActiveBackend()]);
    setProfiles(listed);
    setActiveId(active.id);
    setActiveUrl(active.backendUrl);
  }, [bridge]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Switching restarts the app, so `switchingId` stays set on success. */
  async function switchTo(id: string | null) {
    if (!bridge || !id || id === activeId) return;
    setError(null);
    setSwitchingId(id);
    try {
      await bridge.switchBackend(id);
    } catch (err) {
      setError(errorMessage(err, 'Could not switch backend.'));
      setSwitchingId(null);
    }
  }

  /** `onAdded` runs once the profile exists, before switching or reloading. */
  async function addBackend({ onAdded }: { onAdded?: () => void } = {}) {
    if (!bridge) return;
    setError(null);
    setBusy(true);
    try {
      const created = await bridge.addBackend({ label, backendUrl });
      setBackendUrl(DEFAULT_CLOUD_BACKEND_URL);
      onAdded?.();
      if (afterAdd === 'switch') {
        await bridge.switchBackend(created.id);
      } else {
        await refresh();
      }
    } catch (err) {
      setError(errorMessage(err, 'Could not add backend.'));
    } finally {
      setBusy(false);
    }
  }

  return {
    bridge,
    profiles,
    activeId,
    activeUrl,
    label,
    setLabel,
    backendUrl,
    setBackendUrl,
    error,
    setError,
    busy,
    switchingId,
    isBusy: busy || Boolean(switchingId),
    refresh,
    switchTo,
    addBackend
  };
}
