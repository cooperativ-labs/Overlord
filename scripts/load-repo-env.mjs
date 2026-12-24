import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Source, not the package: wrappers run before install or build, and Node (>=24,
// the repo's engine floor) strips the types itself.
import { loadEnvDefaults } from '../database/src/local-env-file.ts';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(scriptDir, '..');

/** @param {{ repoRoot?: string, profile?: 'development' | 'production', skipKeys?: string[] }} [options] */
export function loadRepoEnvForProfile({
  repoRoot: root = repoRoot,
  profile = 'development',
  skipKeys = []
} = {}) {
  loadEnvDefaults(root, profile, { skipKeys });
  // Development backend resolution reads `OVERLORD_BACKEND_URL_DEV` directly (see
  // `resolveBackendUrl`); we intentionally do NOT mirror it into the production
  // `OVERLORD_BACKEND_URL` so the two channels never collide.
}
