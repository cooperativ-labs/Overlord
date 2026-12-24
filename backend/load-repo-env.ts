import { type EnvProfile, loadEnvDefaults } from '../cli/src/env.ts';

export function loadRepoEnvForProfile(repoRoot: string, profile: EnvProfile): void {
  loadEnvDefaults(repoRoot, profile);
  // Development backend resolution reads `OVERLORD_BACKEND_URL_DEV` directly (see
  // `resolveBackendUrl`); it is intentionally not mirrored into the production
  // `OVERLORD_BACKEND_URL` so the dev and prod channels never collide.
}
