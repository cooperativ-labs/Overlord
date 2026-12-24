/**
 * The "recent project window": how recently the profile's default project must have been
 * modified for a mission composer to preselect it. Stored locally in this browser.
 */
const STORAGE_KEY = 'overlord.defaultProjectWindowMinutes';
const DEFAULT_MINUTES = 15;

/** The stored setting as text, for the settings input. */
export function readDefaultProjectWindowSetting(): string {
  return window.localStorage.getItem(STORAGE_KEY) ?? String(DEFAULT_MINUTES);
}

export function writeDefaultProjectWindowMinutes(minutes: number): void {
  window.localStorage.setItem(STORAGE_KEY, String(minutes));
}

/** `projectId` when that project exists and was modified within the window, else null. */
export function recentDefaultProject(
  projects: readonly { id: string; updatedAt?: string | null }[],
  projectId: string | null | undefined
): string | null {
  const project = projects.find(item => item.id === projectId);
  if (!project?.updatedAt) return null;
  const stored = Number(readDefaultProjectWindowSetting());
  const minutes = Number.isFinite(stored) && stored >= 0 ? stored : DEFAULT_MINUTES;
  return Date.now() - Date.parse(project.updatedAt) <= minutes * 60_000 ? project.id : null;
}
