import { execFileSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { hostname, platform, userInfo } from 'node:os';
import path from 'node:path';

import { computeDeviceFingerprint } from '@overlord/core/service/device-identity';

import { isProcessAlive, listSessionStates } from './state.js';

/** Match only Codex's root shell identity and a currently owned supervisor. */
export function resolveCodexAttachBinding(env = process.env, home?: string) {
  const root = env.CODEX_SESSION_ID?.trim();
  if (!root || root !== env.CODEX_THREAD_ID?.trim()) return null;
  try {
    const matches = listSessionStates(home).filter(
      state =>
        state.rootThreadId === root &&
        state.executionRequestId &&
        isProcessAlive(state.supervisorPid)
    );
    const state = matches.length === 1 ? matches[0] : null;
    if (!state?.executionRequestId || !state.missionId || !state.objectiveId) return null;
    return {
      channelId: state.channelId,
      executionRequestId: state.executionRequestId,
      missionId: state.missionId,
      objectiveId: state.objectiveId,
      workingDirectory: state.cwd,
      rootThreadId: root
    };
  } catch {
    return null;
  }
}

/**
 * The tested receiving profile is the local Mac console user's default Codex
 * store with the official Codex handler. No lookups start or activate an app.
 */
export function localCodexConversationHost(env: NodeJS.ProcessEnv) {
  if (
    platform() !== 'darwin' ||
    env.SSH_CONNECTION ||
    env.SSH_CLIENT ||
    env.SSH_TTY ||
    env.OVERLORD_DEVICE_FINGERPRINT
  )
    return null;
  try {
    const user = userInfo();
    const home = path.join(user.homedir, '.codex');
    if (
      statSync('/dev/console').uid !== user.uid ||
      path.resolve(env.HOME?.trim() || user.homedir) !== user.homedir ||
      path.resolve(env.CODEX_HOME?.trim() || home) !== home
    )
      return null;
    const bundleId = execFileSync(
      '/usr/bin/osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        [
          'ObjC.import("AppKit")',
          'var url = $.NSURL.URLWithString("codex://threads/")',
          'var app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url)',
          'app.isNil() ? "" : ObjC.unwrap($.NSBundle.bundleWithURL(app).bundleIdentifier)'
        ].join('; ')
      ],
      {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore']
      }
    ).trim();
    if (bundleId !== 'com.openai.codex') return null;
    return {
      sessionsDirectory: path.join(realpathSync(home), 'sessions'),
      deviceFingerprint: computeDeviceFingerprint({
        deviceLabel: hostname(),
        devicePlatform: 'darwin'
      }),
      uid: user.uid
    };
  } catch {
    return null;
  }
}

export function rootThreadHasLocalRollout(
  host: NonNullable<ReturnType<typeof localCodexConversationHost>>,
  thread: unknown,
  rootThreadId: string
): boolean {
  if (!thread || typeof thread !== 'object') return false;
  const { id, path: rollout } = thread as { id?: unknown; path?: unknown };
  if (id !== rootThreadId || typeof rollout !== 'string' || !path.isAbsolute(rollout)) return false;
  try {
    const relative = path.relative(host.sessionsDirectory, realpathSync(rollout));
    const stat = statSync(rollout);
    accessSync(rollout, constants.R_OK);
    return (
      relative !== '' &&
      !relative.startsWith('../') &&
      !path.isAbsolute(relative) &&
      relative !== '..' &&
      stat.isFile() &&
      stat.uid === host.uid
    );
  } catch {
    return false;
  }
}
