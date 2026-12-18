import { PROTOCOL_COMMANDS } from '@overlord/contract';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

import { runProtocolCommand } from '../src/commands/protocol.ts';
import { resolveProtocolFileInputs } from '../src/commands/protocol-inputs.ts';
import { printProtocolHelp, SUPPORTED_PROTOCOL_SUBCOMMANDS } from '../src/protocol-help.ts';

function help(subcommand?: string): string {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => void lines.push(args.join(' '));
  try {
    printProtocolHelp({ primaryCommand: 'ovld', subcommand });
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

// Read the real dispatch tables without booting a backend/database in a CLI help test.
const backendCommands = new Map<string, ts.Expression>();
for (const group of [
  'session',
  'items',
  'missions',
  'projects',
  'artifacts',
  'run-queue',
  'objective-queue',
  'search',
  'requests',
  'announcements',
  'agent-launch',
  'mission-cards',
  'mailbox'
]) {
  const source = readFileSync(
    new URL(`../../backend/protocol/${group}.ts`, import.meta.url),
    'utf8'
  );
  const ast = ts.createSourceFile(`${group}.ts`, source, ts.ScriptTarget.Latest, true);
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.name.text.endsWith('Subcommands'))
        continue;
      assert.ok(declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer));
      for (const property of declaration.initializer.properties) {
        assert.ok(ts.isPropertyAssignment(property));
        assert.ok(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name));
        // Entries are literals or built by a local helper call (mailbox.ts).
        assert.ok(
          ts.isObjectLiteralExpression(property.initializer) ||
            ts.isCallExpression(property.initializer)
        );
        backendCommands.set(property.name.text, property.initializer);
      }
    }
  }
}

test('help covers exactly the backend commands plus the two CLI-local commands', () => {
  assert.ok(backendCommands.size > 40);
  assert.deepEqual(
    [...SUPPORTED_PROTOCOL_SUBCOMMANDS].sort(),
    [...backendCommands.keys(), 'capture-change', 'changes'].sort()
  );
  const full = help();
  for (const command of SUPPORTED_PROTOCOL_SUBCOMMANDS) {
    assert.match(full, new RegExp(`^  ${command}\\s`, 'm'), `${command} is in the overview`);
    const scoped = help(command);
    assert.match(scoped, new RegExp(`^${command}:$`, 'm'));
    assert.match(scoped, /Purpose:/);
    assert.match(scoped, /Common flags:/);
    assert.match(scoped, /At most one may use - for stdin/);
    for (const other of SUPPORTED_PROTOCOL_SUBCOMMANDS.filter(name => name !== command)) {
      assert.doesNotMatch(scoped, new RegExp(`^${other}:$`, 'm'));
    }
  }
});

function flagNames(text: string): string[] {
  return (text.match(/--[a-z][a-z0-9-]*/g) ?? []).sort();
}

test('help and the command reference list exactly the generated flags for each command', () => {
  const reference = readFileSync(
    new URL('../docs/01-command-reference.md', import.meta.url),
    'utf8'
  );
  const generated = reference
    .split('<!-- BEGIN GENERATED PROTOCOL FLAGS -->')[1]
    .split('<!-- END GENERATED PROTOCOL FLAGS -->')[0];
  const rows = new Map(
    [...generated.matchAll(/^\| `([a-z-]+)` \| (.*?) \| (.*?) \|$/gm)].map(
      ([, name, required, optional]) => [name, { required, optional }]
    )
  );
  assert.deepEqual([...rows.keys()].sort(), [...SUPPORTED_PROTOCOL_SUBCOMMANDS].sort());

  for (const [command, definition] of Object.entries(PROTOCOL_COMMANDS)) {
    const { requiredFlags, optionalFlags, cliOnlyFlags } = definition;
    const scoped = help(command);
    const block = scoped.slice(scoped.indexOf('  Flags:\n'), scoped.indexOf('  Purpose:\n'));
    const required = requiredFlags.map(group => [...group].sort());
    assert.match(block, /^ {2}Flags:/);
    assert.deepEqual(
      [...block.matchAll(/^ {4}Required: (.+)$/gm)].map(([, group]) => flagNames(group)),
      required,
      `${command} required help flags`
    );
    assert.deepEqual(
      flagNames(block.match(/^ {4}Optional: (.+)$/m)?.[1] ?? ''),
      [...optionalFlags].sort(),
      `${command} optional help flags`
    );
    assert.deepEqual(
      flagNames(block.match(/^ {4}CLI only: (.+)$/m)?.[1] ?? ''),
      [...cliOnlyFlags].sort(),
      `${command} CLI-only help flags`
    );
    const row = rows.get(command)!;
    assert.deepEqual(
      row.required === '—' ? [] : row.required.split(', ').map(flagNames),
      required,
      `${command} required reference flags`
    );
    assert.deepEqual(
      flagNames(row.optional),
      [...optionalFlags, ...cliOnlyFlags].sort(),
      `${command} optional reference flags`
    );
  }
});

test('sync-changes resolves --capture-file as a file-backed payload', async () => {
  const stdin = '{"bindingState":"bound"}';
  const flags = new Map([['--capture-file', '-']]);
  assert.deepEqual(await resolveProtocolFileInputs({ flags, stdin }), {
    fileInputs: { '--capture-file': stdin }
  });
});

test('help covers flags read directly by each backend handler', () => {
  for (const [command, node] of backendCommands) {
    const outputFlags = new Set(help(command).match(/--[a-z-]+/g));
    function visit(child: ts.Node): void {
      if (ts.isStringLiteral(child) && /^--[a-z-]+$/.test(child.text)) {
        assert.ok(outputFlags.has(child.text), `${command} must document ${child.text}`);
      }
      ts.forEachChild(child, visit);
    }
    visit(node);
  }
});

test('help states current project routing, artifact syntax, queue defaults and readiness output', () => {
  assert.match(help(), /require an explicit --project-id/);
  assert.doesNotMatch(help(), /--timeout|--artifacts-json|returns ok=true\|false/);
  assert.match(help('auth-status'), /ready, workspaceId/);
  assert.match(help('queue-objective'), /mission queue, falling back to the project default/);
  for (const command of ['deliver', 'record-work'])
    assert.match(help(command), /--artifacts <json>/);
  assert.match(help('attach'), /--capture-binding is transport metadata computed by the CLI/);
});

test('both scoped help forms are offline and agree for every command', async () => {
  const runtime = new Proxy(
    {},
    {
      get() {
        throw new Error('help accessed the runtime');
      }
    }
  ) as Parameters<typeof runProtocolCommand>[0]['runtime'];
  for (const command of SUPPORTED_PROTOCOL_SUBCOMMANDS) {
    for (const [subcommand, args] of [
      ['help', [command]],
      [command, ['--help']],
      [command, ['-h']]
    ] as const) {
      const lines: string[] = [];
      const original = console.log;
      console.log = (...values: unknown[]) => void lines.push(values.join(' '));
      try {
        await runProtocolCommand({ runtime, subcommand, args: [...args] });
      } finally {
        console.log = original;
      }
      assert.equal(lines.join('\n'), help(command));
    }
  }
});

test('deliver help teaches the canonical known-risk rule and boundary examples', async () => {
  const { KNOWN_RISK_EXAMPLES, KNOWN_RISK_SHORT_RULE } = await import('@overlord/contract');
  const { conciseTextSchema } = await import('@overlord/contract/delivery-report');
  const flat = help('deliver').replace(/\s+/g, ' ');
  assert.match(flat, /Known risks are only credible, consequential failures/);
  assert.match(
    flat,
    /could change whether the PM ships, narrows the rollout, or prioritizes follow-up/
  );
  assert.match(flat, /An empty list is normal/);
  for (const example of KNOWN_RISK_EXAMPLES) {
    assert.ok(flat.includes(example.risk), example.topic);
    // Every example is itself a valid knownRisks item.
    assert.ok(conciseTextSchema.safeParse(example.risk.slice(1, -1)).success, example.topic);
  }
  assert.ok(KNOWN_RISK_SHORT_RULE.length < 200);
  assert.doesNotMatch(help('update'), /Cache invalidation is untested/);
});

test('update and deliver help both teach the canonical suggestion rule', async () => {
  const { DEFERRED_WORK_EXAMPLE, DEFERRED_WORK_GUIDANCE } = await import('@overlord/contract');
  const { deferredWorkFieldSchemas } = await import('@overlord/contract/delivery-report');
  for (const field of Object.keys(
    deferredWorkFieldSchemas
  ) as (keyof typeof deferredWorkFieldSchemas)[]) {
    assert.equal(
      deferredWorkFieldSchemas[field].parse(DEFERRED_WORK_EXAMPLE[field]),
      DEFERRED_WORK_EXAMPLE[field]
    );
  }
  for (const command of ['update', 'deliver']) {
    const flat = help(command).replace(/\s+/g, ' ');
    assert.ok(flat.includes(DEFERRED_WORK_GUIDANCE), command);
    const example = help(command).match(/ {4}Example:\n( {4}\{[\s\S]*?\n {4}\})/);
    assert.ok(example, command);
    assert.deepEqual(JSON.parse(example[1]!), DEFERRED_WORK_EXAMPLE);
  }
});
