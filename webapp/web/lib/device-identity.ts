import { isRemoteBackend } from './api-base.ts';
import { getDesktopBridge } from './desktop-chrome.ts';
import type { ClientDeviceIdentity } from './local-target-types.ts';

const DEVICE_FINGERPRINT_HEADER = 'x-overlord-device-fingerprint';
const DEVICE_LABEL_HEADER = 'x-overlord-device-label';
const DEVICE_PLATFORM_HEADER = 'x-overlord-device-platform';

let cachedIdentity: ClientDeviceIdentity | null = null;
let loadPromise: Promise<ClientDeviceIdentity | null> | null = null;

/**
 * Resolve the client **machine** identity for hosted-backend API calls, or `null`
 * when this client has none. Only the desktop shell bridge exposes a real machine
 * fingerprint; an ordinary browser tab sends no device headers at all, because the
 * headers are a machine-local lookup hint and a browser is not a machine.
 */
export async function resolveClientDeviceIdentity(): Promise<ClientDeviceIdentity | null> {
  if (cachedIdentity) return cachedIdentity;
  if (!loadPromise) {
    loadPromise = (async () => {
      const bridge = getDesktopBridge();
      if (bridge) {
        cachedIdentity = await bridge.getDeviceIdentity();
        return cachedIdentity;
      }
      return null;
    })();
  }
  return loadPromise;
}

export function clientDeviceHeaders(identity: ClientDeviceIdentity): Record<string, string> {
  return {
    [DEVICE_FINGERPRINT_HEADER]: identity.deviceFingerprint,
    ...(identity.deviceLabel ? { [DEVICE_LABEL_HEADER]: identity.deviceLabel } : {}),
    ...(identity.devicePlatform ? { [DEVICE_PLATFORM_HEADER]: identity.devicePlatform } : {})
  };
}

export async function remoteBackendDeviceHeaders(): Promise<Record<string, string>> {
  if (!isRemoteBackend()) return {};
  const identity = await resolveClientDeviceIdentity();
  return identity ? clientDeviceHeaders(identity) : {};
}
