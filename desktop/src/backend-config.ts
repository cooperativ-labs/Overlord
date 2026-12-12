import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { resolveGlobalDataDir } from '../../database/src/local-paths.ts';
import {
  type OverlordTomlValues,
  parseTomlSafe,
  renderOverlordToml
} from '../../database/src/local-toml.ts';

import type { ActiveBackend, BackendProfile } from './backend-profiles.js';

/** The CLI's global `overlord.toml`, inside the shared per-user data directory. */
export function globalConfigPath(): string {
  return path.join(resolveGlobalDataDir(), 'overlord.toml');
}

export function syncOverlordTomlForProfile({
  profile,
  shellOrigin
}: {
  profile: BackendProfile;
  shellOrigin: string;
}): void {
  const targetPath = globalConfigPath();
  mkdirSync(path.dirname(targetPath), { recursive: true });

  const backendMode = profile.mode === 'local' ? 'local' : 'cloud';
  const backendUrl = profile.mode === 'local' ? shellOrigin : profile.backendUrl;
  const parsedShell = new URL(shellOrigin);
  const webHost = parsedShell.hostname;
  const webPort = parsedShell.port
    ? Number(parsedShell.port)
    : parsedShell.protocol === 'https:'
      ? 443
      : 80;

  const existing = existsSync(targetPath) ? readExistingConfig(targetPath) : {};
  const next: OverlordTomlValues = {
    instanceName: existing.instanceName ?? 'Local Overlord',
    backendMode,
    backendUrl,
    webHost: existing.webHost ?? webHost,
    webPort: existing.webPort ?? webPort,
    sqlStudioEnabled: existing.sqlStudioEnabled ?? false,
    sqlStudioHost: existing.sqlStudioHost ?? '127.0.0.1',
    sqlStudioPort: existing.sqlStudioPort ?? 4311,
    sqlStudioBinary: existing.sqlStudioBinary ?? 'sql-studio',
    defaultAgent: existing.defaultAgent ?? 'claude'
  };

  writeFileSync(targetPath, renderOverlordToml(next));
}

export { type OverlordTomlValues, renderOverlordToml };

type ExistingConfig = {
  instance_name?: string;
  web_host?: string;
  web_port?: number;
  sql_studio_enabled?: boolean;
  sql_studio_host?: string;
  sql_studio_port?: number;
  sql_studio_binary?: string;
  default_agent?: string;
};

function readExistingConfig(filePath: string): Partial<OverlordTomlValues> {
  let text = '';
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  const toml = parseTomlSafe<ExistingConfig>(text);
  return {
    instanceName: toml.instance_name,
    webHost: toml.web_host,
    webPort: typeof toml.web_port === 'number' ? toml.web_port : undefined,
    sqlStudioEnabled:
      typeof toml.sql_studio_enabled === 'boolean' ? toml.sql_studio_enabled : undefined,
    sqlStudioHost: toml.sql_studio_host,
    sqlStudioPort: typeof toml.sql_studio_port === 'number' ? toml.sql_studio_port : undefined,
    sqlStudioBinary: toml.sql_studio_binary,
    defaultAgent: toml.default_agent
  };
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
