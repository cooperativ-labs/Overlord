#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { URL } from 'node:url';

import { parse } from 'yaml';

const source = new URL('../contract/protocol-commands.yaml', import.meta.url);
const table = new URL('../packages/contract/src/generated/protocol-flags.ts', import.meta.url);
const reference = new URL('../cli/docs/01-command-reference.md', import.meta.url);
const spec = parse(await readFile(source, 'utf8'));
const check = process.argv.includes('--check');

function flagGroups(command, entries = []) {
  return entries.map(entry => {
    const alternatives = entry.split(' | ');
    for (const flag of alternatives) {
      if (!/^--[a-z][a-z0-9-]*$/.test(flag)) {
        throw new Error(`Invalid Protocol flag on ${command}: ${flag}`);
      }
    }
    return alternatives;
  });
}

const commands = new Map();
for (const group of Object.values(spec)) {
  if (typeof group !== 'object' || group === null) continue;
  for (const [command, definition] of Object.entries(group)) {
    const transport = definition?.transport;
    if (transport !== 'protocol' && transport !== 'cli-local') continue;
    if (commands.has(command)) throw new Error(`Duplicate Protocol command: ${command}`);

    const requiredFlags = flagGroups(command, definition.requiredFlags);
    if (definition.requiresSessionKey && !requiredFlags.some(group => group.includes('--session-key'))) {
      requiredFlags.unshift(['--session-key']);
    }
    const requiresSessionKey = requiredFlags.some(group => group.length === 1 && group[0] === '--session-key');
    if (requiresSessionKey && definition.requiresSessionKey !== true) {
      throw new Error(`${command} requires --session-key but is missing requiresSessionKey: true`);
    }
    const optionalFlags = flagGroups(command, definition.optionalFlags).flat();
    const cliOnlyFlags = flagGroups(command, definition.cliOnlyFlags).flat();
    const flags = [...new Set([...requiredFlags.flat(), ...optionalFlags])].sort();
    commands.set(command, {
      transport,
      summary: definition.cliSummary ?? definition.description ?? command,
      requiredFlags,
      optionalFlags,
      cliOnlyFlags,
      flags,
      fileFlags: [...flags, ...cliOnlyFlags].filter(flag => flag.endsWith('-file')),
      requiresSessionKey,
      cliCacheOptionalSessionKey: definition.cliCacheOptionalSessionKey === true,
      cliObjectiveScope: definition.cliObjectiveScope === true
    });
  }
}

const rows = [...commands].sort(([left], [right]) => left.localeCompare(right, 'en'));
const generated = `// Generated from contract/protocol-commands.yaml by yarn protocol:generate.
import { type ProtocolCommandDefinition } from '../protocol-commands.js';

export const PROTOCOL_COMMANDS: Readonly<Record<string, ProtocolCommandDefinition>> = {
${rows.map(([name, metadata]) => {
  const fields = Object.entries(metadata).map(([field, value]) => `    ${field}: ${JSON.stringify(value)}`);
  return `  '${name}': {\n${fields.join(',\n')}\n  }`;
}).join(',\n')}
};
`;

const doc = await readFile(reference, 'utf8');
const start = '<!-- BEGIN GENERATED PROTOCOL FLAGS -->';
const end = '<!-- END GENERATED PROTOCOL FLAGS -->';
const tableStart = doc.indexOf(start);
const tableEnd = doc.indexOf(end);
if (tableStart === -1 || tableEnd <= tableStart) {
  throw new Error('Missing generated Protocol flags markers in the CLI command reference.');
}
const formatFlags = (flags, separator) => flags.map(flag => `\`${flag}\``).join(separator);
const referenceRows = [
  '| Subcommand | Required flags | Optional flags |',
  '| --- | --- | --- |',
  ...rows.map(([name, { requiredFlags, optionalFlags, cliOnlyFlags }]) => {
    const required = requiredFlags.map(group => formatFlags(group, ' or ')).join(', ');
    const optional = formatFlags([...optionalFlags, ...cliOnlyFlags], ', ');
    return `| \`${name}\` | ${required || '—'} | ${optional || '—'} |`;
  })
];
const generatedDoc = `${doc.slice(0, tableStart)}${start}\n${referenceRows.join('\n')}\n${doc.slice(tableEnd)}`;

for (const [path, content] of [[table, generated], [reference, generatedDoc]]) {
  if (check) {
    if ((await readFile(path, 'utf8')) !== content) {
      throw new Error(`${path.pathname} is stale. Run yarn protocol:generate.`);
    }
  } else {
    await writeFile(path, content);
  }
}
