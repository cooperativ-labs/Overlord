import { useCallback, useState } from 'react';

import { getDesktopBridge } from '../desktop-chrome.ts';
import { errorMessage } from '../error-message.ts';

/**
 * Wraps the desktop shell's native directory dialog. `canBrowse` is false in a
 * plain browser (no bridge), so callers hide the Browse button there. Pass
 * `enabled: false` to force it off even when the bridge exists.
 *
 * `onError` receives `null` when a browse starts (clear the previous error) and
 * a message when the dialog fails.
 */
export function useDirectoryPicker({
  onChoose,
  onError,
  enabled = true
}: {
  onChoose: (path: string) => void;
  onError: (message: string | null) => void;
  enabled?: boolean;
}) {
  const [isBrowsing, setIsBrowsing] = useState(false);
  const canBrowse = enabled && typeof getDesktopBridge()?.chooseDirectory === 'function';

  const browse = useCallback(async () => {
    const chooseDirectory = getDesktopBridge()?.chooseDirectory;
    if (!chooseDirectory) return;
    onError(null);
    setIsBrowsing(true);
    try {
      const chosen = await chooseDirectory();
      if (chosen) onChoose(chosen);
    } catch (err) {
      onError(errorMessage(err, 'Failed to choose directory.'));
    } finally {
      setIsBrowsing(false);
    }
  }, [onChoose, onError]);

  return { canBrowse, isBrowsing, browse, resetBrowsing: () => setIsBrowsing(false) };
}
