import { existsSync } from 'node:fs';

import { resolveGlobalConfigPath } from '../../database/src/local-paths.ts';
import { type OverlordTomlValues, updateOverlordToml } from '../../database/src/local-toml.ts';

import { hostOf, portOf } from './backend-lifecycle.js';
import type { ActiveBackend, BackendProfile } from './backend-profiles.js';

/** Create the global `overlord.toml` on first run; an existing file is left alone. */
export function ensureGlobalOverlordToml(values: Partial<OverlordTomlValues>): void {
  const filePath = resolveGlobalConfigPath();
  if (existsSync(filePath)) return;
  updateOverlordToml({ filePath, values });
}

/**
 * Point the global `overlord.toml` at the active profile. Only `backend_mode` and `backend_url`
 * change in an existing file. Throws, leaving the file untouched, when it is not valid TOML.
 */
export function syncOverlordTomlForProfile({
  profile,
  shellOrigin
}: {
  profile: BackendProfile;
  shellOrigin: string;
}): void {
  updateOverlordToml({
    filePath: resolveGlobalConfigPath(),
    values:
      profile.mode === 'local'
        ? { backendMode: 'local', backendUrl: shellOrigin }
        : { backendMode: 'cloud', backendUrl: profile.backendUrl },
    newFileValues: { webHost: hostOf(shellOrigin), webPort: portOf(shellOrigin) }
  });
}

/**
 * Run a global `overlord.toml` write without letting it stop the app: the shell and its embedded
 * server do not need the file, so a broken or read-only one is reported instead.
 */
export function attemptConfigWrite(write: () => void, report: (message: string) => void): void {
  try {
    write();
  } catch (error) {
    report(error instanceof Error ? error.message : String(error));
  }
}

export function activeBackendForRenderer(active: ActiveBackend): {
  id: string;
  label: string;
  mode: 'local' | 'remote';
  backendUrl: string;
  apiBaseUrl: string;
  shellOrigin: string;
} {
  return {
    id: active.id,
    label: active.label,
    mode: active.mode,
    backendUrl: active.apiBaseUrl,
    apiBaseUrl: active.apiBaseUrl,
    shellOrigin: active.shellOrigin
  };
}
