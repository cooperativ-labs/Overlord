import { semverAtLeast } from '@overlord/core/service/semver';

import { harnessVersionGates, readHarnessVersion } from './harness-version.js';

/**
 * Antigravity hook health for `ovld agent-setup antigravity` and `ovld doctor`.
 *
 * The Overlord plugin's hooks read `hookEventName`, `cwd` and `toolCall.id`, which agy adds to
 * hook input in 1.5.4 (connectors/adapters/antigravity/harness-capabilities.yaml `versionRange`,
 * read through `harnessVersionGates`). An older agy still runs the hooks, but its payloads name no event, so prompts and file edits
 * are not captured. That is worth a warning, never a failed install.
 */
export function detectAgyVersion(binary = 'agy'): string | null {
  return readHarnessVersion(binary);
}

/** A warning when the installed agy predates the hook fields the connector reads. */
export function antigravityHookVersionWarnings(agyVersion: string | null): string[] {
  const minimum = harnessVersionGates('antigravity').minimum;
  if (!agyVersion || !minimum) return [];
  if (semverAtLeast(agyVersion, minimum)) return [];
  return [
    `agy ${agyVersion} is older than ${minimum}: its hook payloads carry no ` +
      'event name, so Overlord cannot capture prompts or file edits in Antigravity. ' +
      'Run `agy update`.'
  ];
}
