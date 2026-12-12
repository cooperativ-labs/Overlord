/** Edits to Codex's user-owned `config.toml` and `default.rules`. */

const CODEX_RULES_START = '# overlord:permissions:start';
const CODEX_RULES_END = '# overlord:permissions:end';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Add or replace one scalar in a TOML section without touching unrelated user configuration. */
export function setTomlScalar({
  content,
  section,
  key,
  value
}: {
  content: string;
  section?: string;
  key: string;
  value: string;
}): string {
  const assignment = `${key} = ${value}`;
  const keyPattern = new RegExp(`^([ \\t]*)${escapeRegExp(key)}[ \\t]*=.*$`, 'm');

  if (!section) {
    const firstSection = content.search(/^[ \t]*\[/m);
    const prefix = firstSection === -1 ? content : content.slice(0, firstSection);
    const suffix = firstSection === -1 ? '' : content.slice(firstSection);
    if (keyPattern.test(prefix)) return content.replace(keyPattern, assignment);
    return `${assignment}\n${prefix ? `\n${prefix.replace(/^\n+/, '')}` : ''}${suffix}`;
  }

  const header = new RegExp(`^[ \\t]*\\[${escapeRegExp(section)}\\][ \\t]*(?:#.*)?$`, 'm');
  const match = header.exec(content);
  if (!match || match.index === undefined) {
    const separator = content.trimEnd() ? '\n\n' : '';
    return `${content.trimEnd()}${separator}[${section}]\n${assignment}\n`;
  }

  const sectionStart = match.index;
  const bodyStart = sectionStart + match[0].length;
  const nextSectionOffset = content.slice(bodyStart).search(/^[ \t]*\[/m);
  const sectionEnd = nextSectionOffset === -1 ? content.length : bodyStart + nextSectionOffset;
  const body = content.slice(bodyStart, sectionEnd);
  if (keyPattern.test(body)) {
    return `${content.slice(0, bodyStart)}${body.replace(keyPattern, assignment)}${content.slice(sectionEnd)}`;
  }
  // Append after the section's last line, keeping the blank lines that separate it from the next.
  const lastLine = body.replace(/\s+$/, '');
  const trailing = body.slice(lastLine.length) || '\n';
  return `${content.slice(0, bodyStart)}${lastLine}\n${assignment}${trailing}${content.slice(sectionEnd)}`;
}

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
