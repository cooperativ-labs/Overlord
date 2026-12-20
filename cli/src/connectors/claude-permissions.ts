import { semverAtLeast } from '@overlord/core/service/semver';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { readJsonObject, writeJsonFile } from './shared.js';

/**
 * Safe default permission rules for Overlord MCP tools in Claude Code (coo:1566.e1yh).
 *
 * The Claude plugin bundles only the hidden `overlord-hooks` server, so the Overlord tools a
 * session can call come from the hosted Overlord MCP server, added under a name the user
 * chose (`claude mcp add`) or as a claude.ai connector (`mcp__claude_ai_<name>__…`). The rules
 * therefore glob the server segment, which deny and ask rules allow.
 *
 * The defaults only add friction: `ask` for destructive tools, never `allow` and never `deny`.
 * Recorded on Claude Code 2.1.328, 2.1.340, 2.1.351, 2.1.352 and 2.1.353 (claude -p against a
 * scripted Messages API): `ask` on `mcp__*__overlord_delete_missions` in user settings stops the
 * call even when `--allowedTools` allows the server. A one-parameter rule such as
 * `mcp__ovl__overlord_delete_missions(projectId:a)` in a settings file takes effect from 2.1.352
 * and is ignored before it, so any future parameter rule carries `minVersion: '2.1.352'`.
 *
 * Overlord records the rules it added in its own state file. A rule the user already had is
 * never recorded, so removal can never take it away, and a recorded rule the user deleted from
 * settings is not added back.
 */

export type ClaudePermissionRule = {
  behavior: 'ask' | 'deny';
  rule: string;
  /** Lowest Claude Code version that honours the rule in a settings file. */
  minVersion: string;
};

/** Claude Code 2.1.352 added one-parameter deny and ask rules on MCP tools in settings files. */
export const CLAUDE_MCP_PARAMETER_RULE_MIN_VERSION = '2.1.352';

export const CLAUDE_DEFAULT_PERMISSION_RULES: readonly ClaudePermissionRule[] = [
  { behavior: 'ask', rule: 'mcp__*__overlord_delete_missions', minVersion: '2.1.328' },
  { behavior: 'ask', rule: 'mcp__*__overlord_delete_objectives', minVersion: '2.1.328' }
];

type RuleKey = `${ClaudePermissionRule['behavior']}:${string}`;

type PermissionRulesState = {
  schemaVersion: 1;
  /** Rules Overlord wrote to settings and still owns. */
  added: RuleKey[];
  /** Rules Overlord once added that the user later removed; never re-added. */
  declinedByUser: RuleKey[];
};

export type ClaudePermissionRulesResult = {
  added: string[];
  removed: string[];
  skipped: string[];
  messages: string[];
};

const keyOf = (rule: Pick<ClaudePermissionRule, 'behavior' | 'rule'>): RuleKey =>
  `${rule.behavior}:${rule.rule}`;

function splitKey(key: RuleKey): { behavior: 'ask' | 'deny'; rule: string } {
  const index = key.indexOf(':');
  return { behavior: key.slice(0, index) as 'ask' | 'deny', rule: key.slice(index + 1) };
}

export function claudePermissionStatePath(overlordClaudeRoot: string): string {
  return path.join(overlordClaudeRoot, 'permission-rules.json');
}

function readState(statePath: string): PermissionRulesState {
  const raw = readJsonObject(statePath);
  const strings = (value: unknown): RuleKey[] =>
    Array.isArray(value) ? value.filter((item): item is RuleKey => typeof item === 'string') : [];
  return {
    schemaVersion: 1,
    added: strings(raw?.added),
    declinedByUser: strings(raw?.declinedByUser)
  };
}

function ruleList(settings: Record<string, unknown>, behavior: 'ask' | 'deny'): string[] | null {
  const permissions = settings.permissions;
  if (permissions === undefined) return [];
  if (permissions === null || typeof permissions !== 'object' || Array.isArray(permissions))
    return null;
  const list = (permissions as Record<string, unknown>)[behavior];
  if (list === undefined) return [];
  return Array.isArray(list) && list.every(item => typeof item === 'string') ? [...list] : null;
}

function setRuleList(
  settings: Record<string, unknown>,
  behavior: 'ask' | 'deny',
  list: string[]
): void {
  const permissions = (settings.permissions ?? {}) as Record<string, unknown>;
  if (list.length > 0) permissions[behavior] = list;
  else delete permissions[behavior];
  settings.permissions = permissions;
}

/**
 * Add the default rules Overlord owns to `<configDir>/settings.json`, and remove rules Overlord
 * added earlier that are no longer defaults. User rules are never changed or duplicated.
 */
export function applyClaudePermissionDefaults({
  configDir,
  overlordClaudeRoot,
  claudeVersion,
  dryRun,
  rules = CLAUDE_DEFAULT_PERMISSION_RULES
}: {
  configDir: string;
  overlordClaudeRoot: string;
  claudeVersion: string | null;
  dryRun: boolean;
  rules?: readonly ClaudePermissionRule[];
}): ClaudePermissionRulesResult {
  const result: ClaudePermissionRulesResult = { added: [], removed: [], skipped: [], messages: [] };
  const settingsPath = path.join(configDir, 'settings.json');
  const statePath = claudePermissionStatePath(overlordClaudeRoot);
  const state = readState(statePath);

  const exists = readJsonObject(settingsPath);
  const settings: Record<string, unknown> = exists ?? {};
  if (exists === null && existsSync(settingsPath)) {
    result.messages.push(
      `Left Claude permission rules unchanged: ${settingsPath} is not a JSON object.`
    );
    return result;
  }

  const lists = { ask: ruleList(settings, 'ask'), deny: ruleList(settings, 'deny') };
  if (lists.ask === null || lists.deny === null) {
    result.messages.push(
      `Left Claude permission rules unchanged: permissions.ask or permissions.deny in ${settingsPath} is not a list of strings.`
    );
    return result;
  }
  const current = { ask: lists.ask, deny: lists.deny };

  const wanted = new Set<RuleKey>();
  for (const rule of rules) {
    if (!claudeVersion || !semverAtLeast(claudeVersion, rule.minVersion)) {
      result.skipped.push(rule.rule);
      continue;
    }
    wanted.add(keyOf(rule));
  }
  if (result.skipped.length > 0) {
    result.messages.push(
      claudeVersion
        ? `Skipped Claude permission rules that need a newer Claude Code than ${claudeVersion}: ${result.skipped.join(', ')}.`
        : `Skipped Claude permission rules because the Claude Code version is unknown: ${result.skipped.join(', ')}.`
    );
  }

  const added = new Set(state.added);
  const declined = new Set(state.declinedByUser);

  // A rule Overlord added that is gone from settings was removed by the user: respect that.
  for (const key of [...added]) {
    const { behavior, rule } = splitKey(key);
    if (!current[behavior].includes(rule)) {
      added.delete(key);
      declined.add(key);
    }
  }

  for (const key of [...added]) {
    if (wanted.has(key)) continue;
    const { behavior, rule } = splitKey(key);
    current[behavior] = current[behavior].filter(item => item !== rule);
    added.delete(key);
    result.removed.push(rule);
  }

  for (const key of wanted) {
    if (added.has(key) || declined.has(key)) continue;
    const { behavior, rule } = splitKey(key);
    if (current[behavior].includes(rule)) continue; // the user's own rule: leave it unowned
    current[behavior].push(rule);
    added.add(key);
    result.added.push(rule);
  }

  if (result.added.length > 0) {
    result.messages.push(
      `${dryRun ? 'Would add' : 'Added'} Claude permission rules that ask before destructive Overlord tools: ${result.added.join(', ')}.`
    );
  }
  if (result.removed.length > 0) {
    result.messages.push(
      `${dryRun ? 'Would remove' : 'Removed'} Claude permission rules Overlord no longer sets: ${result.removed.join(', ')}.`
    );
  }
  if (dryRun) return result;

  const changedSettings = result.added.length > 0 || result.removed.length > 0;
  if (changedSettings) {
    setRuleList(settings, 'ask', current.ask);
    setRuleList(settings, 'deny', current.deny);
    writeJsonFile(settingsPath, settings);
  }
  const nextState: PermissionRulesState = {
    schemaVersion: 1,
    added: [...added].sort(),
    declinedByUser: [...declined].sort()
  };
  const previous = JSON.stringify({ added: state.added, declinedByUser: state.declinedByUser });
  if (
    changedSettings ||
    previous !==
      JSON.stringify({ added: nextState.added, declinedByUser: nextState.declinedByUser })
  ) {
    writeJsonFile(statePath, nextState);
  }
  return result;
}

/** Remove only the rules Overlord recorded as its own, for an uninstall. */
export function removeClaudePermissionDefaults({
  configDir,
  overlordClaudeRoot,
  dryRun
}: {
  configDir: string;
  overlordClaudeRoot: string;
  dryRun: boolean;
}): ClaudePermissionRulesResult {
  return applyClaudePermissionDefaults({
    configDir,
    overlordClaudeRoot,
    claudeVersion: null,
    dryRun,
    rules: []
  });
}
