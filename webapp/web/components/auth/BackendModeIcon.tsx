import { Cloud, Server } from 'lucide-react';

/** Cloud icon for a remote backend profile, server icon for the local one. */
export function BackendModeIcon({ mode }: { mode: 'local' | 'remote' | undefined }) {
  return mode === 'remote' ? (
    <Cloud className="size-4 shrink-0" />
  ) : (
    <Server className="size-4 shrink-0" />
  );
}
