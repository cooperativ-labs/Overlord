import { config as loadEnv } from 'dotenv';
import path from 'node:path';

import { type EnvProfile, normalizeEnvFileValue } from '../cli/src/env.ts';

export function loadRepoEnvForProfile(repoRoot: string, profile: EnvProfile): void {
  const fileName = profile === 'production' ? '.env.prod' : '.env.local';
  loadEnvFile(path.join(repoRoot, fileName));
  // Development backend resolution reads `OVERLORD_BACKEND_URL_DEV` directly (see
  // `resolveBackendUrl`); it is intentionally not mirrored into the production
  // `OVERLORD_BACKEND_URL` so the dev and prod channels never collide.
}

function loadEnvFile(envPath: string): void {
  const result = loadEnv({ path: envPath, processEnv: {}, quiet: true });
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(result.parsed ?? {})) {
    merged[key] = normalizeEnvFileValue({
      key,
      value,
      baseDir: path.dirname(envPath)
    });
  }

  for (const [key, value] of Object.entries(merged)) {
    if (!(key in process.env) || !process.env[key]?.trim()) {
      process.env[key] = value;
    }
  }
}
