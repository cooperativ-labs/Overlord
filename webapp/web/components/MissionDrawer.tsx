import type { ReactNode } from 'react';

import { useResizableSheetWidth } from '@/lib/hooks/use-resizable-width.ts';

const STORAGE_KEY = 'mission-drawer-width';
const DEFAULT_WIDTH = 420;
// Must stay >= MissionPanel's intrinsic `min-w-[375px]`: the panel can't shrink
// below that, so a smaller drawer would force the panel to overflow this aside's
// `overflow-hidden` container and clip its items off the right edge of the app.
const MIN_WIDTH = 375;
const MAX_WIDTH = 640;

export function MissionDrawer({ children }: { children: ReactNode }) {
  const { width, onResizePointerDown } = useResizableSheetWidth({
    storageKey: STORAGE_KEY,
    defaultWidth: DEFAULT_WIDTH,
    minWidth: MIN_WIDTH,
    maxWidth: MAX_WIDTH,
    alwaysResizable: true
  });

  return (
    <aside
      className="relative flex h-full min-h-0 shrink-0 flex-col border-l border-(--color-border)"
      style={{ width: width ?? DEFAULT_WIDTH }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize mission panel"
        className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-accent/20"
        onPointerDown={onResizePointerDown}
      />
      <div className="min-h-0 flex-1 overflow-hidden bg-(--color-surface-0)">{children}</div>
    </aside>
  );
}
