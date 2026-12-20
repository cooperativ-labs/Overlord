import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { ClaudeCommandResult } from '../src/claude-hook-health.ts';
import { setupConnector } from '../src/connectors.ts';
import {
  applyClaudePermissionDefaults,
  CLAUDE_DEFAULT_PERMISSION_RULES,
  claudePermissionStatePath,
  removeClaudePermissionDefaults
} from '../src/connectors/claude-permissions.ts';

const DEFAULTS = CLAUDE_DEFAULT_PERMISSION_RULES.map(rule => rule.rule);

function sandbox() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ovld-claude-perms-'));
  const configDir = path.join(root, '.claude');
  const overlordClaudeRoot = path.join(root, '.ovld', 'claude');
  mkdirSync(configDir, { recursive: true });
  return {
    root,
    configDir,
    overlordClaudeRoot,
    settingsPath: path.join(configDir, 'settings.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

const readSettings = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

test('defaults are ask rules only, never allow or deny, gated on the plugin floor', () => {
  assert.ok(CLAUDE_DEFAULT_PERMISSION_RULES.length > 0);
  for (const rule of CLAUDE_DEFAULT_PERMISSION_RULES) {
    assert.equal(rule.behavior, 'ask');
    assert.match(rule.rule, /^mcp__\*__overlord_delete_/);
    assert.equal(rule.minVersion, '2.1.328');
  }
});

test('fresh install adds the defaults once and keeps other settings', () => {
  const box = sandbox();
  try {
    writeFileSync(
      box.settingsPath,
      JSON.stringify({ enabledPlugins: { 'overlord@overlord-local': true } })
    );
    const first = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.353',
      dryRun: false
    });
    assert.deepEqual(first.added, DEFAULTS);
    const settings = readSettings(box.settingsPath);
    assert.deepEqual(settings.permissions.ask, DEFAULTS);
    assert.deepEqual(settings.enabledPlugins, { 'overlord@overlord-local': true });

    const second = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.353',
      dryRun: false
    });
    assert.deepEqual(second.added, []);
    assert.deepEqual(second.messages, []);
    assert.deepEqual(readSettings(box.settingsPath).permissions.ask, DEFAULTS);
  } finally {
    box.cleanup();
  }
});

test('an existing user rule is neither duplicated nor owned, so removal leaves it', () => {
  const box = sandbox();
  try {
    writeFileSync(
      box.settingsPath,
      JSON.stringify({
        permissions: {
          ask: [DEFAULTS[0], 'Bash(rm *)'],
          deny: ['mcp__github__create_pull_request(repo:acme*)'],
          allow: ['Read']
        }
      })
    );
    const result = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.352',
      dryRun: false
    });
    assert.deepEqual(result.added, DEFAULTS.slice(1));
    const settings = readSettings(box.settingsPath);
    assert.deepEqual(settings.permissions.ask, [DEFAULTS[0], 'Bash(rm *)', ...DEFAULTS.slice(1)]);
    assert.deepEqual(settings.permissions.deny, ['mcp__github__create_pull_request(repo:acme*)']);
    assert.deepEqual(settings.permissions.allow, ['Read']);

    const removed = removeClaudePermissionDefaults({ ...box, dryRun: false });
    assert.deepEqual(removed.removed, DEFAULTS.slice(1));
    const after = readSettings(box.settingsPath);
    assert.deepEqual(after.permissions.ask, [DEFAULTS[0], 'Bash(rm *)']);
    assert.deepEqual(after.permissions.deny, ['mcp__github__create_pull_request(repo:acme*)']);
    assert.deepEqual(after.permissions.allow, ['Read']);
  } finally {
    box.cleanup();
  }
});

test('uninstall removes every rule Overlord added and drops an emptied list', () => {
  const box = sandbox();
  try {
    applyClaudePermissionDefaults({ ...box, claudeVersion: '2.1.353', dryRun: false });
    const removed = removeClaudePermissionDefaults({ ...box, dryRun: false });
    assert.deepEqual(removed.removed.sort(), [...DEFAULTS].sort());
    assert.deepEqual(readSettings(box.settingsPath).permissions, {});
  } finally {
    box.cleanup();
  }
});

test('a rule the user deleted after setup is not added back', () => {
  const box = sandbox();
  try {
    applyClaudePermissionDefaults({ ...box, claudeVersion: '2.1.353', dryRun: false });
    const settings = readSettings(box.settingsPath);
    settings.permissions.ask = settings.permissions.ask.filter(
      (rule: string) => rule !== DEFAULTS[0]
    );
    writeFileSync(box.settingsPath, JSON.stringify(settings));

    const rerun = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.353',
      dryRun: false
    });
    assert.deepEqual(rerun.added, []);
    assert.deepEqual(readSettings(box.settingsPath).permissions.ask, DEFAULTS.slice(1));
    const state = JSON.parse(
      readFileSync(claudePermissionStatePath(box.overlordClaudeRoot), 'utf8')
    );
    assert.deepEqual(state.declinedByUser, [`ask:${DEFAULTS[0]}`]);
  } finally {
    box.cleanup();
  }
});

test('a default Overlord no longer ships is removed on re-run', () => {
  const box = sandbox();
  try {
    const old = [
      ...CLAUDE_DEFAULT_PERMISSION_RULES,
      { behavior: 'ask' as const, rule: 'mcp__*__overlord_old_tool', minVersion: '2.1.328' }
    ];
    applyClaudePermissionDefaults({ ...box, claudeVersion: '2.1.353', dryRun: false, rules: old });
    const rerun = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.353',
      dryRun: false
    });
    assert.deepEqual(rerun.removed, ['mcp__*__overlord_old_tool']);
    assert.deepEqual(readSettings(box.settingsPath).permissions.ask, DEFAULTS);
  } finally {
    box.cleanup();
  }
});

test('older or unknown Claude Code versions skip the rules with a clear message', () => {
  const box = sandbox();
  try {
    const old = applyClaudePermissionDefaults({ ...box, claudeVersion: '2.1.300', dryRun: false });
    assert.deepEqual(old.added, []);
    assert.deepEqual(old.skipped, DEFAULTS);
    assert.match(old.messages.join('\n'), /need a newer Claude Code than 2\.1\.300/);

    const parameterRule = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.351',
      dryRun: false,
      rules: [
        {
          behavior: 'deny',
          rule: 'mcp__*__overlord_delete_missions(projectId:p)',
          minVersion: '2.1.352'
        }
      ]
    });
    assert.deepEqual(parameterRule.skipped, ['mcp__*__overlord_delete_missions(projectId:p)']);

    const unknown = applyClaudePermissionDefaults({ ...box, claudeVersion: null, dryRun: false });
    assert.match(unknown.messages.join('\n'), /version is unknown/);
    assert.equal(existsSync(box.settingsPath), false);
  } finally {
    box.cleanup();
  }
});

test('dry run reports the rules it would add and writes nothing', () => {
  const box = sandbox();
  try {
    const result = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.353',
      dryRun: true
    });
    assert.deepEqual(result.added, DEFAULTS);
    assert.match(result.messages.join('\n'), /^Would add Claude permission rules/);
    assert.equal(existsSync(box.settingsPath), false);
    assert.equal(existsSync(claudePermissionStatePath(box.overlordClaudeRoot)), false);
  } finally {
    box.cleanup();
  }
});

test('settings that are not a JSON object, or a malformed rule list, are left alone', () => {
  const box = sandbox();
  try {
    writeFileSync(box.settingsPath, '{ not json');
    const broken = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.353',
      dryRun: false
    });
    assert.match(broken.messages[0], /not a JSON object/);
    assert.equal(readFileSync(box.settingsPath, 'utf8'), '{ not json');

    writeFileSync(box.settingsPath, JSON.stringify({ permissions: { ask: 'mcp__x' } }));
    const malformed = applyClaudePermissionDefaults({
      ...box,
      claudeVersion: '2.1.353',
      dryRun: false
    });
    assert.match(malformed.messages[0], /not a list of strings/);
    assert.deepEqual(readSettings(box.settingsPath), { permissions: { ask: 'mcp__x' } });
  } finally {
    box.cleanup();
  }
});

test('ovld agent-setup claude writes the rules once into the setup home', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'ovld-claude-setup-perms-'));
  const fake = (args: string[]): ClaudeCommandResult => {
    if (args[0] === '--version')
      return { status: 0, stdout: '2.1.353 (Claude Code)\n', stderr: '' };
    if (args[0] === 'mcp' && args[1] === 'get')
      return {
        status: 0,
        stdout: 'plugin:overlord:overlord-hooks:\n  Status: ✔ Connected\n',
        stderr: ''
      };
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const first = setupConnector({ agentKey: 'claude', home, claudeRunner: fake });
    assert.match(first.warnings.join('\n'), /Added Claude permission rules/);
    const settingsPath = path.join(home, '.claude', 'settings.json');
    assert.deepEqual(readSettings(settingsPath).permissions.ask, DEFAULTS);
    const second = setupConnector({ agentKey: 'claude', home, claudeRunner: fake });
    assert.doesNotMatch(second.warnings.join('\n'), /permission rules/);
    assert.deepEqual(readSettings(settingsPath).permissions.ask, DEFAULTS);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
