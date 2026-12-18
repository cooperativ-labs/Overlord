import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { LocalTargetCapabilities } from './local-target/types.ts';
import { claudeWakeDisabled } from './claude-cloud-wake-policy.ts';
import type { LiveRoute } from './latch-wake.ts';

const root = () => process.env.LATCH_HOME || join(homedir(), '.latch');
const registrations = () => join(root(), 'overlord-wakes');
function owned(path: string, directory = false) {
  const stat = lstatSync(path);
  return (
    stat.uid === process.getuid?.() &&
    !(stat.mode & 0o022) &&
    (directory ? stat.isDirectory() : stat.isFile() && stat.size <= 65536)
  );
}
function observer(id: string) {
  if (typeof id !== 'string' || !/^ses_[a-zA-Z0-9]+$/.test(id)) return null;
  const dir = join(root(), 'sessions', id);
  const path = join(dir, 'conversation-source-binding.json');
  if (
    !owned(root(), true) ||
    !owned(join(root(), 'sessions'), true) ||
    !owned(dir, true) ||
    !owned(path)
  )
    return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

// The CLI and runner share a user account. Register only an observed native
// conversation, binding it to possession of the freshly issued Protocol key.
export function registerLatchWake(key: string, nativeId: string) {
  const id = process.env.LATCH_SESSION_ID;
  if (!id || !nativeId) return;
  try {
    if (observer(id)?.agentSessionId !== nativeId) return;
    mkdirSync(registrations(), { recursive: true, mode: 0o700 });
    if (!owned(registrations(), true)) return;
    const hash = createHash('sha256').update(key).digest('hex');
    const proof = createHash('sha256')
      .update('latch-wake:' + hash)
      .digest('hex');
    writeFileSync(join(registrations(), proof), JSON.stringify({ id, nativeId }), {
      mode: 0o600,
      flag: 'wx'
    });
  } catch {
    /* Missing or unverifiable observation leaves polling intact. */
  }
}

export function registeredSession(route: LiveRoute): string | null {
  try {
    if (!route.registration || !/^[a-f0-9]{64}$/.test(route.registration)) return null;
    const file = join(registrations(), route.registration);
    if (!owned(registrations(), true) || !owned(file)) return null;
    const { id, nativeId } = JSON.parse(readFileSync(file, 'utf8'));
    const binding = observer(id);
    return nativeId && binding?.connector === route.connector && binding.agentSessionId === nativeId
      ? id
      : null;
  } catch {
    return null;
  }
}

export async function executeLatchWake(
  provider: LocalTargetCapabilities,
  input: Record<string, unknown>,
  authorize?: () => Promise<void>
) {
  const route = input.route as LiveRoute;
  const deadline = Date.parse(String(input.deadline));
  if (
    !authorize ||
    !route ||
    !['claude', 'codex'].includes(route.connector) ||
    !Number.isFinite(deadline) ||
    deadline <= Date.now() ||
    claudeWakeDisabled() ||
    !/^[a-f0-9-]{36}$/.test(String(input.wakeId))
  )
    return { outcome: 'disabled' };
  const id = route.providerSessionId ?? registeredSession(route);
  if (typeof id !== 'string' || !/^ses_[a-zA-Z0-9]+$/.test(id)) return { outcome: 'polling' };
  // The Hub can briefly retain an idle snapshot after the terminal exits.
  const inspection = await provider.inspectLatchSession({ providerSessionId: id });
  if (!inspection.ok)
    return { outcome: inspection.code === 'LATCH_SESSION_ABSENT' ? 'refused' : 'unavailable' };
  if (inspection.value.providerSessionId !== id || inspection.value.state !== 'running')
    return { outcome: 'refused' };
  const result = await provider.sendLatchMessage({
    providerSessionId: id,
    operationId: 'overlord-inbox-' + input.wakeId,
    text: 'Overlord inbox alert. Check your Overlord inbox.',
    waitForIdleMs: 0,
    notAfter: String(input.deadline),
    alert: {
      connector: route.connector,
      authorize: async () => {
        await authorize();
        if (
          Date.now() >= deadline ||
          claudeWakeDisabled() ||
          (!route.providerSessionId && registeredSession(route) !== id)
        )
          throw new Error('Expired');
      }
    }
  });
  if (!result.ok) return { outcome: 'unavailable' };
  const { status, held, pollingOnly } = result.value;
  if (pollingOnly) return { outcome: 'polling' };
  if (status === 'accepted') return { outcome: 'sent', ...(held ? { held: true } : {}) };
  return { outcome: status === 'ambiguous' ? 'uncertain' : 'refused' };
}
