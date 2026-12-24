import { setTomlScalar } from '@overlord/database';

/** Edits to Codex's user-owned `config.toml` and `default.rules`. */

const CODEX_RULES_START = '# overlord:permissions:start';
const CODEX_RULES_END = '# overlord:permissions:end';

/**
 * Merge the Overlord permission profile into Codex's global config. The narrowly
 * targeted assignments are idempotent; all unrelated TOML, including other
 * profiles and feature flags, remains untouched.
 */
export function mergeCodexConfig(existingContent: string): string {
  let content = setTomlScalar({
    content: existingContent,
    key: 'default_permissions',
    value: '"overlord"'
  });
  content = setTomlScalar({ content, section: 'features', key: 'js_repl', value: 'false' });
  content = setTomlScalar({ content, section: 'features', key: 'network_proxy', value: 'true' });
  content = setTomlScalar({
    content,
    section: 'permissions.overlord',
    key: 'description',
    value: '"Workspace access with ovld.ai network access."'
  });
  content = setTomlScalar({
    content,
    section: 'permissions.overlord',
    key: 'extends',
    value: '":workspace"'
  });
  content = setTomlScalar({
    content,
    section: 'permissions.overlord.network',
    key: 'enabled',
    value: 'true'
  });
  return setTomlScalar({
    content,
    section: 'permissions.overlord.network.domains',
    key: '"**.ovld.ai"',
    value: '"allow"'
  });
}

/** Add or replace Overlord's marked block in Codex's `default.rules`. */
export function mergeCodexRules(existingContent: string): string {
  const managedBlock = [
    CODEX_RULES_START,
    'prefix_rule(',
    '  pattern = ["npx", "overlord", "protocol"],',
    '  decision = "allow",',
    '  justification = "Allow all Overlord protocol commands without prompts.",',
    ')',
    '',
    'prefix_rule(',
    '  pattern = ["ovld", "protocol"],',
    '  decision = "allow",',
    '  justification = "Allow all Overlord protocol commands without prompts.",',
    ')',
    CODEX_RULES_END
  ].join('\n');

  const startIndex = existingContent.indexOf(CODEX_RULES_START);
  const endIndex = existingContent.indexOf(CODEX_RULES_END);
  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    const before = existingContent.slice(0, startIndex).trimEnd();
    const after = existingContent.slice(endIndex + CODEX_RULES_END.length).trimStart();
    if (!before && !after) return `${managedBlock}\n`;
    if (!before) return `${managedBlock}\n\n${after}`;
    if (!after) return `${before}\n\n${managedBlock}\n`;
    return `${before}\n\n${managedBlock}\n\n${after}`;
  }

  const trimmed = existingContent.trimEnd();
  if (!trimmed) return `${managedBlock}\n`;
  return `${trimmed}\n\n${managedBlock}\n`;
}
