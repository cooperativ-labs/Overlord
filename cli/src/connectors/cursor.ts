import path from 'node:path';

import { asRecordOrNull } from '../records.js';

import { readUserJsonObject, writeJsonFile } from './shared.js';
import { createHarnessWriter } from './writer.js';

const CURSOR_HOOK_COMMANDS = {
  beforeSubmitPrompt: 'plugins/local/overlord/hooks/overlord-user-prompt-submit.sh',
  postToolUse: 'plugins/local/overlord/hooks/overlord-post-tool-use.sh',
  stop: 'plugins/local/overlord/hooks/overlord-stop.sh'
} as const;
const CURSOR_PROTOCOL_PERMISSION = 'Shell(ovld protocol:*)';

/** Merge Cursor harness hooks and permission rules without clobbering user settings. */
function configureCursorHarness({ home, dryRun }: { home: string; dryRun: boolean }): string[] {
  const cursorDir = path.join(home, '.cursor');
  return [
    ...mergeCursorHooks({ hooksPath: path.join(cursorDir, 'hooks.json'), dryRun }),
    ...mergeCursorPermissions({ settingsPath: path.join(cursorDir, 'settings.json'), dryRun })
  ];
}

function mergeCursorHooks({ hooksPath, dryRun }: { hooksPath: string; dryRun: boolean }): string[] {
  const current = readUserJsonObject(hooksPath);
  if (current.problem !== null) {
    return [
      `${current.problem} Setup did not merge Overlord's Cursor hooks into it. ` +
        `Fix the file, then re-run \`ovld agent-setup cursor\`.`
    ];
  }
  const hooks: Record<string, unknown> = current.value ?? { version: 1, hooks: {} };
  const hookEntries = asRecordOrNull(hooks.hooks) ?? {};
  const mergeHook = ({
    event,
    command,
    marker,
    extra = {}
  }: {
    event: string;
    command: string;
    marker: string;
    extra?: Record<string, unknown>;
  }): boolean => {
    const entries = Array.isArray(hookEntries[event]) ? [...(hookEntries[event] as unknown[])] : [];
    const alreadyInstalled = entries.some(entry => {
      if (!entry || typeof entry !== 'object') return false;
      const installedCommand = (entry as Record<string, unknown>).command;
      return typeof installedCommand === 'string' && installedCommand.includes(marker);
    });
    if (alreadyInstalled) return false;
    entries.push({ command, ...extra });
    hookEntries[event] = entries;
    return true;
  };

  const installedHookEvents = [
    mergeHook({
      event: 'beforeSubmitPrompt',
      command: CURSOR_HOOK_COMMANDS.beforeSubmitPrompt,
      marker: 'overlord-user-prompt-submit'
    }) && 'beforeSubmitPrompt',
    mergeHook({
      event: 'postToolUse',
      command: CURSOR_HOOK_COMMANDS.postToolUse,
      marker: 'overlord-post-tool-use',
      extra: { matcher: 'Shell|Write|Edit|MultiEdit|NotebookEdit|StrReplace' }
    }) && 'postToolUse',
    mergeHook({
      event: 'stop',
      command: CURSOR_HOOK_COMMANDS.stop,
      marker: 'overlord-stop',
      extra: { loop_limit: 1 }
    }) && 'stop'
  ].filter((event): event is string => Boolean(event));

  if (installedHookEvents.length === 0) return [];
  if (dryRun) return [`Would merge ${installedHookEvents.join(', ')} hooks into ${hooksPath}.`];
  hooks.hooks = hookEntries;
  writeJsonFile(hooksPath, hooks);
  return [];
}

function mergeCursorPermissions({
  settingsPath,
  dryRun
}: {
  settingsPath: string;
  dryRun: boolean;
}): string[] {
  const current = readUserJsonObject(settingsPath);
  if (current.problem !== null) {
    return [
      `${current.problem} Make sure its permissions.allow list has ${CURSOR_PROTOCOL_PERMISSION}, ` +
        `or fix the file and re-run \`ovld agent-setup cursor\`.`
    ];
  }
  const settings = current.value ?? {};
  const permissions = asRecordOrNull(settings.permissions) ?? {};
  const allow = Array.isArray(permissions.allow) ? (permissions.allow as unknown[]) : [];
  if (allow.includes(CURSOR_PROTOCOL_PERMISSION)) return [];
  if (dryRun) return [`Would add ${CURSOR_PROTOCOL_PERMISSION} to ${settingsPath}.`];
  permissions.allow = [...allow, CURSOR_PROTOCOL_PERMISSION];
  settings.permissions = permissions;
  writeJsonFile(settingsPath, settings);
  return [];
}

export const cursorWriter = createHarnessWriter({
  agentKey: 'cursor',
  configure: configureCursorHarness
});
