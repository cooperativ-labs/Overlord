import { useQuery } from '@tanstack/react-query';

import type { LocalTargetServerCapability } from './api.ts';
import { api } from './api.ts';
import { getDesktopBridge } from './desktop-chrome.ts';
import type { CapabilityResult, LocalTargetBridgeCall } from './local-target-types.ts';
import { queryClient } from './query-client.ts';
import { keys } from './query-keys.ts';

const SERVER_META_STALE_MS = 60_000;

const selectLocalTarget = (meta: { capabilities: { localTarget: LocalTargetServerCapability } }) =>
  meta.capabilities.localTarget;

/** Reads the server's local-target capability from the shared `keys.meta` query. */
async function resolveServerLocalTarget(): Promise<LocalTargetServerCapability> {
  try {
    const meta = await queryClient.fetchQuery({
      queryKey: keys.meta,
      queryFn: api.meta,
      staleTime: SERVER_META_STALE_MS,
      retry: false
    });
    return selectLocalTarget(meta);
  } catch {
    return 'unavailable';
  }
}

/** The server capability, or undefined while loading; idle when the desktop bridge answers. */
function useServerLocalTarget(): LocalTargetServerCapability | undefined {
  return useQuery({
    queryKey: keys.meta,
    queryFn: api.meta,
    select: selectLocalTarget,
    enabled: !hasDesktopLocalTargetBridge(),
    staleTime: SERVER_META_STALE_MS
  }).data;
}

/** True when the desktop shell exposes the unified local-target IPC bridge. */
export function hasDesktopLocalTargetBridge(): boolean {
  return getDesktopBridge() !== undefined;
}

/**
 * Invoke a checkout-local capability through the desktop bridge when available,
 * otherwise through the loopback SQLite dev proxy, otherwise fail typed.
 */
export async function invokeLocalTarget<T>(
  call: LocalTargetBridgeCall
): Promise<CapabilityResult<T>> {
  const bridge = getDesktopBridge();
  if (bridge) return (await bridge.invokeLocalTarget(call)) as CapabilityResult<T>;

  const serverCapability = await resolveServerLocalTarget();
  if (serverCapability === 'in_process_server') {
    return (await api.invokeLocalTarget(call)) as CapabilityResult<T>;
  }

  return {
    ok: false,
    code: 'LOCAL_TARGET_REQUIRED',
    message: 'Open Overlord Desktop to browse linked checkouts on this machine.',
    target: {
      executionTargetId: null,
      deviceLabel: null,
      transport: 'in_process'
    }
  };
}

/** True when checkout-local capabilities can run (desktop bridge or loopback dev proxy). */
export function useLocalTargetCapabilityAvailable(): boolean {
  const capability = useServerLocalTarget();
  if (hasDesktopLocalTargetBridge()) return true;
  return capability === 'in_process_server';
}

/** True when neither the desktop bridge nor the dev server proxy is available. */
export function useLocalTargetUnavailable(): boolean {
  const capability = useServerLocalTarget();
  if (hasDesktopLocalTargetBridge()) return false;
  return capability === 'unavailable';
}

export async function isLocalTargetCapabilityAvailable(): Promise<boolean> {
  if (hasDesktopLocalTargetBridge()) return true;
  const capability = await resolveServerLocalTarget();
  return capability === 'in_process_server';
}
