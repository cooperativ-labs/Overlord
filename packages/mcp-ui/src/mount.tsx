import './styles/widget.css';

import { type ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { HostBridgeProvider } from './bridge/host-bridge.tsx';

/** Mounts one widget inside the host bridge. Every widget entry calls this once. */
export function mountWidget(children: ReactNode): void {
  const element = document.getElementById('root');
  if (!element) throw new Error('Widget root element is missing.');
  createRoot(element).render(
    <StrictMode>
      <HostBridgeProvider>{children}</HostBridgeProvider>
    </StrictMode>
  );
}
