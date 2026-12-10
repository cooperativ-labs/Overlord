import { Maximize, Minimize } from 'lucide-react';
import { useState } from 'react';

import { useRequestDisplayMode } from '../bridge/host-bridge.tsx';

export function FullscreenControl() {
  const { current, isAvailable, request } = useRequestDisplayMode();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mode = current === 'fullscreen' ? 'inline' : 'fullscreen';

  if (!isAvailable(mode)) return null;

  async function changeMode() {
    setPending(true);
    setError(null);
    const result = await request(mode);
    if (!result.ok) setError(result.error.message);
    setPending(false);
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        className="ov-button whitespace-nowrap"
        disabled={pending}
        onClick={() => void changeMode()}
      >
        {mode === 'fullscreen' ? (
          <Maximize aria-hidden="true" className="size-3.5" />
        ) : (
          <Minimize aria-hidden="true" className="size-3.5" />
        )}
        {mode === 'fullscreen' ? 'Full screen' : 'Exit full screen'}
      </button>
      {error ? (
        <span role="status" className="text-xs text-muted-foreground">
          {error}
        </span>
      ) : null}
    </div>
  );
}
