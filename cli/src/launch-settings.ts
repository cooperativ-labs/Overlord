import type { BackendClient } from './backend-client.js';

export function launchSettingsPath(workspaceId: string, suffix = ''): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/launch-settings${suffix}`;
}

type WorkspaceSummary = { id?: unknown; isActive?: unknown };

/**
 * Resolved once per process: repeated launch/claim cycles must not re-list
 * workspaces on every poll. Cache successful lookups so a transient failure
 * can recover on the next launch.
 */
// A long-lived runner can be repointed at another backend by its service
// environment.  Cache per client/backend, rather than globally, so an active
// workspace learned from one account can never leak into requests for another.
let cachedWorkspaceIds = new WeakMap<BackendClient, string>();

/** Reset the memoized workspace (tests only). */
export function resetLaunchSettingsWorkspaceCache(): void {
  cachedWorkspaceIds = new WeakMap<BackendClient, string>();
}

/**
 * The workspace a launch-settings call should address: the caller-supplied one
 * when known, otherwise the acting user's active workspace (falling back to a
 * sole membership). An unresolvable workspace yields `null`.
 */
export async function resolveLaunchSettingsWorkspaceId({
  backend,
  workspaceId
}: {
  backend: BackendClient;
  workspaceId?: string | null;
}): Promise<string | null> {
  const explicit = workspaceId?.trim();
  if (explicit) return explicit;
  const cached = cachedWorkspaceIds.get(backend);
  if (cached !== undefined) return cached;

  let resolved: string | null = null;
  try {
    const workspaces = await backend.get<WorkspaceSummary[]>('/api/workspaces');
    const rows = Array.isArray(workspaces) ? workspaces : [];
    const ids = rows
      .map(row => (typeof row.id === 'string' && row.id.trim() ? row.id.trim() : null))
      .filter((id): id is string => id !== null);
    const active = rows.find(row => row.isActive === true);
    const activeId =
      active && typeof active.id === 'string' && active.id.trim() ? active.id.trim() : null;
    resolved = activeId ?? (ids.length === 1 ? (ids[0] ?? null) : null);
  } catch {
    resolved = null;
  }
  if (resolved) cachedWorkspaceIds.set(backend, resolved);
  return resolved;
}

export async function requireLaunchSettingsWorkspaceId(options: {
  backend: BackendClient;
  workspaceId?: string | null;
}): Promise<string> {
  const workspaceId = await resolveLaunchSettingsWorkspaceId(options);
  if (!workspaceId) {
    throw new Error('Unable to resolve a workspace for launch settings. Specify a workspace.');
  }
  return workspaceId;
}

/**
 * Read launch settings for `workspaceId` (or the resolved active workspace).
 * Rejects with the backend error so callers can report *why* settings could not
 * be read instead of silently degrading.
 */
export async function fetchLaunchSettings<T>({
  backend,
  workspaceId
}: {
  backend: BackendClient;
  workspaceId?: string | null;
}): Promise<T> {
  const resolved = await requireLaunchSettingsWorkspaceId({ backend, workspaceId });
  return backend.get<T>(launchSettingsPath(resolved));
}

/**
 * The harness mode the acting user chose for `agent` on this machine (Settings → Terminal & IDE,
 * ADR 0092), or `null`. Never throws: a settings read that fails leaves the default (`hooks`),
 * because an experimental mode must never be entered by accident.
 */
export async function fetchAgentHarnessMode({
  backend,
  workspaceId,
  agent
}: {
  backend: BackendClient;
  workspaceId?: string | null;
  agent: string;
}): Promise<string | null> {
  try {
    const settings = await fetchLaunchSettings<{
      agentConfigs?: Record<string, { harnessMode?: unknown } | undefined>;
    }>({ backend, workspaceId });
    const mode = settings?.agentConfigs?.[agent]?.harnessMode;
    return typeof mode === 'string' ? mode : null;
  } catch {
    return null;
  }
}
