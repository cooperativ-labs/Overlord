import {
  DEFERRED_WORK_EXAMPLE_TEXT,
  DEFERRED_WORK_GUIDANCE,
  PROTOCOL_CLI_ONLY_FLAGS,
  PROTOCOL_FLAGS,
  type ProtocolRequestBody
} from '@overlord/contract';
import type {
  ActionItem,
  ActionItemsView,
  MissionCard,
  ObjectiveQueueView,
  ProjectMissionsView,
  QueueEntry
} from '@overlord/contract/mcp-render';
import {
  bindMcpProtocol,
  overlordMcpToolCatalog,
  overlordMcpToolDefinitions
} from '@overlord/contract/mcp-tools';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { manageRunQueueProtocolCall } from '../mcp/dispatch.ts';
import { renderHumanActionItems } from '../mcp/render-action-items.ts';
import { renderMissionCards, renderProjectMissions } from '../mcp/render-missions.ts';
import { renderObjectiveQueue } from '../mcp/render-queue.ts';
import { compactRunQueueResponse } from '../mcp/run-queue-detail.ts';
import { compactSearchResponse } from '../mcp/search-detail.ts';
import { dispatchMcpRequest, toolErrorText } from '../mcp/server.ts';
import { hostedMcpProtocolBindings, hostedMcpToolDefinitions } from '../mcp/tool-catalog.ts';
import { hostedMcpWidgetResources, readHostedMcpWidget } from '../mcp/widgets.ts';
import { ServiceError } from '../packages/core/service/errors.ts';

import { stubWidgetDist } from './mcp-widget-fixture.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');

function protocolCall(name: string, args: Record<string, unknown>) {
  const binding = hostedMcpProtocolBindings.get(name);
  assert.ok(binding, name);
  return bindMcpProtocol(binding, args);
}

type ToolContract = {
  name: string;
  required: string[];
  properties: string[];
};

function normalizeTools(tools: Array<Record<string, any>>): ToolContract[] {
  return tools
    .map(tool => {
      const inputSchema = tool.inputSchema ?? {};
      return {
        name: String(tool.name),
        required: [...(inputSchema.required ?? [])].sort(),
        properties: Object.keys(inputSchema.properties ?? {}).sort()
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function hostedToolContracts(): ToolContract[] {
  return normalizeTools(hostedMcpToolDefinitions);
}

function encodeMcpMessage(message: Record<string, unknown>): string {
  return `${JSON.stringify(message)}\n`;
}

function parseMcpMessages(buffer: Buffer): Array<Record<string, any>> {
  return buffer
    .toString('utf8')
    .split('\n')
    .filter(line => line.trim())
    .map(line => JSON.parse(line));
}

async function localToolDefinitions(scriptPath: string): Promise<Array<Record<string, any>>> {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: repoRoot,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
  child.stderr.on('data', chunk => stderrChunks.push(Buffer.from(chunk)));

  child.stdin.write(encodeMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  child.stdin.end();

  const exitCode = await new Promise<number | null>(resolve => {
    child.on('exit', resolve);
  });

  assert.equal(
    exitCode,
    0,
    `${scriptPath} failed: ${Buffer.concat(stderrChunks).toString('utf8')}`
  );
  const messages = parseMcpMessages(Buffer.concat(stdoutChunks));
  const response = messages.find(message => message.id === 1);
  assert.ok(response, `${scriptPath} did not return a tools/list response`);
  assert.ifError(response.error);
  return response.result.tools;
}

async function localToolContracts(scriptPath: string): Promise<ToolContract[]> {
  return normalizeTools(await localToolDefinitions(scriptPath));
}

function assertChangeTrackingSchema(tools: Array<Record<string, any>>): void {
  for (const name of [
    'overlord_update_session',
    'overlord_deliver_session',
    'overlord_record_work'
  ]) {
    const tool = tools.find(definition => definition.name === name);
    assert.ok(tool, `${name} is published`);
    const properties = tool.inputSchema.properties as Record<string, any>;
    assert.equal(properties.changeRationales, undefined, `${name} retires changeRationales`);
    assert.equal(properties.changedFiles, undefined, `${name} retires changedFiles`);
    assert.equal(properties.declaredPaths?.type, 'array', `${name} publishes declaredPaths`);
    assert.equal(properties.declaredPaths.items.type, 'string');
  }

  const changes = tools.find(definition => definition.name === 'overlord_changes');
  assert.ok(changes, 'overlord_changes is published');
  assert.equal(changes.annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(changes.inputSchema.properties).sort(), [
    'missionId',
    'objectiveId'
  ]);
  assert.match(changes.description, /server_objective/);
}

/**
 * Calls one tool on the local shim with a fake `ovld` binary. The fake prints
 * its argv as JSON, or, with `conflict`, prints a conflict body on stdout and
 * exits 1 as the CLI does for mission_summary_conflict.
 */
async function callLocalShimTool(
  name: string,
  args: Record<string, unknown>,
  {
    conflict = false,
    response: stubResponse
  }: { conflict?: boolean; response?: Record<string, unknown> } = {}
): Promise<Record<string, any>> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ovld-shim-'));
  try {
    const fakeBin = path.join(dir, 'ovld');
    await writeFile(
      fakeBin,
      stubResponse
        ? `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(stubResponse))});\n`
        : conflict
          ? `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ code: 'mission_summary_conflict', missionSummary: { contentRevision: 9 } }));\nprocess.exit(1);\n`
          : `#!/usr/bin/env node\nconst { readFileSync } = process.getBuiltinModule('node:fs');\nconst argv = process.argv.slice(2);\nconst fileInputs = Object.fromEntries(argv.flatMap((flag, index) => flag.startsWith('--') && flag.endsWith('-file') ? [[flag, readFileSync(argv[index + 1] === '-' ? 0 : argv[index + 1], 'utf8')]] : []));\nprocess.stdout.write(JSON.stringify({ argv, fileInputs }));\n`
    );
    await chmod(fakeBin, 0o755);
    const child = spawn(
      process.execPath,
      [path.join(repoRoot, 'connectors/core/scripts/overlord-mcp.mjs')],
      { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, OVLD_BIN: fakeBin } }
    );
    const stdoutChunks: Buffer[] = [];
    child.stdout.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
    child.stdin.write(
      encodeMcpMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args }
      })
    );
    child.stdin.end();
    await new Promise(resolve => child.on('exit', resolve));
    const response = parseMcpMessages(Buffer.concat(stdoutChunks)).find(
      message => message.id === 1
    );
    assert.ok(response, `${name} returned no response`);
    if (!conflict) assert.ok(!response.result?.isError, response.result?.content?.[0]?.text);
    const argv = response.result?.structuredContent?.argv as string[] | undefined;
    if (argv?.[0] === 'protocol') {
      const command = argv[1]!;
      const allowed = PROTOCOL_FLAGS[command];
      assert.ok(allowed, `MCP shim called undeclared command ${command}`);
      for (const flag of argv.slice(2).filter(arg => arg.startsWith('--'))) {
        const key = flag.split('=')[0]!;
        assert.ok(
          allowed.includes(key) || PROTOCOL_CLI_ONLY_FLAGS[command]?.includes(key),
          `MCP shim sent ${command} ${flag}`
        );
      }
    }
    return response.result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function flagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

const MISSION_SUMMARY_ARG = {
  baseContentRevision: 3,
  headline: 'Retries survive provider outages.',
  summary: 'Implemented and tested, not deployed.',
  closeItems: [{ id: 'item-1', status: 'done', reason: 'Fixed in this objective.' }]
};

test('local MCP forwards compact attach context unchanged and both catalogs describe directives', async () => {
  const response = {
    agentInstructions: 'Use directives and objectives.',
    mission: { displayId: 'coo:1' },
    objective: { displayId: 'coo:1.abcd' },
    objectives: [{ displayId: 'coo:1.efgh', state: 'complete', objective: 'Earlier work' }],
    directives: [{ type: 'user_follow_up', summary: 'Continue with my change' }],
    session: { sessionKey: 'test-session' },
    artifacts: [],
    attachments: [],
    sharedState: [],
    missionSummary: { contentRevision: 1, headline: 'Mission outcome', openItems: [] }
  };
  const result = await callLocalShimTool(
    'overlord_attach_session',
    { objectiveId: 'coo:1.abcd' },
    { response }
  );
  assert.deepEqual(result.structuredContent, response);
  assert.deepEqual(JSON.parse(result.content[0].text), response);
  for (const tools of [
    await localToolDefinitions(path.join(repoRoot, 'connectors/core/scripts/overlord-mcp.mjs')),
    hostedMcpToolDefinitions
  ]) {
    const attach = tools.find(tool => tool.name === 'overlord_attach_session');
    assert.match(String(attach?.description), /current-objective directives/);
  }
});

test('local MCP shim attaches with --connection-method mcp', async () => {
  const result = await callLocalShimTool('overlord_attach_session', { objectiveId: 'coo:1.abcd' });
  const argv = result.structuredContent.argv as string[];
  assert.equal(argv[1], 'attach');
  assert.equal(flagValue(argv, '--connection-method'), 'mcp');
});

test('local MCP shim reads objective changes with --connection-method mcp', async () => {
  const result = await callLocalShimTool('overlord_changes', { objectiveId: 'coo:1.abcd' });
  const argv = result.structuredContent.argv as string[];
  assert.equal(argv[1], 'objective-changes');
  assert.equal(flagValue(argv, '--connection-method'), 'mcp');
});

test('local MCP shim forwards missionSummary on deliver with the delivery report', async () => {
  const result = await callLocalShimTool('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'sess_x',
    summary: 'Done.',
    knownRisks: ['Risk'],
    artifacts: [{ type: 'text', label: 'Notes', content: 'x'.repeat(10_000) }],
    declaredPaths: Array.from({ length: 60 }, (_, i) => `src/${'x'.repeat(150)}${i}.ts`),
    missionSummary: MISSION_SUMMARY_ARG
  });
  const argv = result.structuredContent.argv as string[];
  assert.equal(argv[1], 'deliver');
  const artifacts = JSON.parse(result.structuredContent.fileInputs['--artifacts-file']);
  assert.deepEqual(artifacts, [{ type: 'text', label: 'Notes', content: 'x'.repeat(10_000) }]);
  assert.equal(JSON.parse(result.structuredContent.fileInputs['--declared-paths-file']).length, 60);
  assert.equal(argv.filter(value => value === '-').length, 1);
  assert.ok(!existsSync(flagValue(argv, '--declared-paths-file')!), 'private file was removed');
  const files = result.structuredContent.fileInputs;
  const payload = JSON.parse(files['--payload-file']);
  assert.deepEqual(JSON.parse(files['--mission-summary-file']), MISSION_SUMMARY_ARG);
  assert.equal(payload.missionSummary, undefined);
  assert.deepEqual(payload.deliveryReport.agentReport, { knownRisks: ['Risk'] });
});

test('local MCP shim sends no payload on a summary-only deliver', async () => {
  const result = await callLocalShimTool('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'sess_x',
    summary: 'Done.'
  });
  assert.deepEqual(result.structuredContent.fileInputs, {});
});

test('local MCP shim forwards missionSummary on record-work', async () => {
  const recordSummary = {
    headline: MISSION_SUMMARY_ARG.headline,
    summary: MISSION_SUMMARY_ARG.summary
  };
  const result = await callLocalShimTool('overlord_record_work', {
    projectId: 'p1',
    objective: 'Did it.',
    summary: 'Done.',
    missionSummary: recordSummary
  });
  const files = result.structuredContent.fileInputs;
  assert.deepEqual(JSON.parse(files['--mission-summary-file']), recordSummary);
  assert.deepEqual(JSON.parse(files['--payload-file']), { objective: 'Did it.', summary: 'Done.' });
});

test('local MCP shim returns the conflict baseline the CLI prints on stdout', async () => {
  const result = await callLocalShimTool(
    'overlord_deliver_session',
    { objectiveId: 'coo:1.abcd', sessionKey: 'sess_x', summary: 'Done.' },
    { conflict: true }
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /mission_summary_conflict/);
  assert.match(result.content[0].text, /"contentRevision":9/);
});

test('local MCP bridge tools stay in sync with hosted MCP registry', async () => {
  const expected = hostedToolContracts();
  // The Codex, Cursor, and Antigravity shims are rendered from this one core
  // script; per-adapter rendering is covered by cli connector-core-render tests.
  const scripts = ['connectors/core/scripts/overlord-mcp.mjs'];

  for (const relativePath of scripts) {
    assert.deepEqual(await localToolContracts(path.join(repoRoot, relativePath)), expected);
  }
});

test('local MCP shim publishes the shared contract catalog verbatim, minus outputSchema', async () => {
  const local = await localToolDefinitions(
    path.join(repoRoot, 'connectors/core/scripts/overlord-mcp.mjs')
  );
  const expected = overlordMcpToolDefinitions({ defaultAgent: '__OVERLORD_ADAPTER_KEY__' }).map(
    ({ outputSchema: _outputSchema, ...tool }) => tool
  );
  assert.deepEqual(local, expected);
});

test('hosted MCP tools are the shared contract catalog plus widget and task metadata', () => {
  const shared = overlordMcpToolDefinitions({ defaultAgent: 'hosted-mcp' });
  assert.deepEqual(
    hostedMcpToolDefinitions.map(({ _meta: _widget, execution: _execution, ...tool }) => tool),
    shared
  );
  const attach = hostedMcpToolDefinitions.find(tool => tool.name === 'overlord_attach_session');
  assert.match(
    String((attach?.inputSchema.properties as Record<string, any>).agent.description),
    /Defaults to hosted-mcp\./
  );
});

test('hosted and local lifecycle tools expose declared paths and no rationale inputs', async () => {
  assertChangeTrackingSchema(hostedMcpToolDefinitions);
  const local = await localToolDefinitions(
    path.join(repoRoot, 'connectors/core/scripts/overlord-mcp.mjs')
  );
  assertChangeTrackingSchema(local);
});

test('hosted and local MCP teach the canonical suggestion rule in draft and direct delivery', async () => {
  const local = await localToolDefinitions(
    path.join(repoRoot, 'connectors/core/scripts/overlord-mcp.mjs')
  );
  for (const tools of [hostedMcpToolDefinitions, local]) {
    const update = tools.find(tool => tool.name === 'overlord_update_session')!;
    const deliver = tools.find(tool => tool.name === 'overlord_deliver_session')!;
    const updateProps = update.inputSchema.properties as Record<string, any>;
    const deliverProps = deliver.inputSchema.properties as Record<string, any>;
    const draftContent =
      updateProps.reportDraft.properties.operations.items.properties.content.description;
    for (const description of [draftContent, deliverProps.deferredWork.description]) {
      assert.ok(description.includes(DEFERRED_WORK_GUIDANCE));
      assert.ok(description.includes(DEFERRED_WORK_EXAMPLE_TEXT));
    }
  }
});

test('hosted MCP tool metadata is publication-ready', () => {
  for (const tool of hostedMcpToolDefinitions) {
    assert.match(tool.description, /^Use this /, `${tool.name} has a scoped tool description`);
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} has an input object schema`);
    assert.equal(tool.outputSchema.type, 'object', `${tool.name} has an output object schema`);
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} labels reads`);
    assert.equal(
      typeof tool.annotations?.destructiveHint,
      'boolean',
      `${tool.name} labels destructive behavior`
    );
    assert.equal(
      typeof tool.annotations?.openWorldHint,
      'boolean',
      `${tool.name} labels external publication behavior`
    );
  }
});

test('every MCP binding accounts for its published inputs and uses declared Protocol flags', () => {
  const special = [];
  for (const { name, protocol, inputSchema } of overlordMcpToolCatalog({ defaultAgent: 'test' })) {
    if (!protocol) {
      special.push(name);
      continue;
    }
    const {
      subcommand,
      args = {},
      missionScope,
      flags,
      alternative,
      payload,
      detail,
      cliFlagWhenMissing
    } = protocol;
    const inputs = [
      ...Object.keys(args),
      ...Object.keys(payload?.fields ?? {}),
      ...(missionScope ? ['missionId', 'objectiveId'] : []),
      ...(detail ? ['detail'] : [])
    ].sort();
    assert.deepEqual(inputs, Object.keys(inputSchema.properties as object).sort(), name);
    const argFlags = Object.values(args).flatMap(spec =>
      typeof spec === 'string' ? [spec] : [spec.flag, spec.falseFlag].filter(Boolean)
    );
    for (const flag of [
      ...Object.keys(flags ?? {}),
      ...argFlags,
      ...(missionScope ? ['--mission-id', '--objective-id'] : []),
      ...(payload ? [payload.flag] : [])
    ]) {
      assert.ok(
        flag && PROTOCOL_FLAGS[subcommand]?.includes(flag),
        `${name} maps to ${subcommand} ${flag}`
      );
    }
    if (cliFlagWhenMissing) {
      assert.ok(PROTOCOL_CLI_ONLY_FLAGS[subcommand]?.includes(cliFlagWhenMissing.flag), name);
    }
    if (alternative) {
      for (const key of alternative.keep) {
        const flag = args[key];
        assert.ok(
          PROTOCOL_FLAGS[alternative.subcommand]?.includes(
            typeof flag === 'string' ? flag : (flag?.flag ?? '')
          ),
          name
        );
      }
    }
  }
  assert.deepEqual(special.sort(), [
    'overlord_manage_run_queue',
    'overlord_render_human_action_items',
    'overlord_render_mission_cards',
    'overlord_render_project_missions',
    'overlord_render_queue'
  ]);
});

test('both MCP transports omit false switches and emit declared negated flags', async () => {
  const args = { objectiveId: 'coo:1.abcd', autoAdvance: false, summary: '' };
  const expected = {
    '--objective-id': args.objectiveId,
    '--no-auto-advance': true,
    '--summary': ''
  };
  assert.deepEqual(protocolCall('overlord_update_objective', args).body.flags, expected);
  const local = await callLocalShimTool('overlord_update_objective', args);
  assert.deepEqual(local.structuredContent.argv, [
    'protocol',
    'update-objective',
    '--objective-id',
    args.objectiveId,
    '--no-auto-advance',
    '--summary',
    ''
  ]);

  const reportArgs = { objectiveId: args.objectiveId, sessionKey: 'key', includeWithdrawn: false };
  assert.equal(
    '--include-withdrawn' in protocolCall('overlord_report_draft', reportArgs).body.flags,
    false
  );
  const report = await callLocalShimTool('overlord_report_draft', reportArgs);
  assert.equal(report.structuredContent.argv.includes('--include-withdrawn'), false);
});

test('both MCP transports pass a resource-only update including an explicit clear', async () => {
  const objectiveId = 'coo:1.abcd';
  for (const resourceKey of ['chat-kit', '']) {
    const args = { objectiveId, resourceKey };
    assert.deepEqual(protocolCall('overlord_update_objective', args).body.flags, {
      '--objective-id': objectiveId,
      '--resource': resourceKey
    });
    const local = await callLocalShimTool('overlord_update_objective', args);
    assert.deepEqual(local.structuredContent.argv, [
      'protocol',
      'update-objective',
      '--objective-id',
      objectiveId,
      '--resource',
      resourceKey
    ]);
  }
});

test('hosted MCP request builders use declared Protocol flags and file inputs', () => {
  const cases: Array<[string, ProtocolRequestBody]> = [
    [
      'deliver',
      protocolCall('overlord_deliver_session', {
        objectiveId: 'coo:1.abcd',
        sessionKey: 'sess_x',
        summary: 'Complete',
        artifacts: [{ type: 'text', label: 'Notes', content: 'Done' }],
        declaredPaths: ['src/notes.md'],
        missionSummary: { headline: 'Complete', summary: 'Reviewed' }
      }).body
    ],
    [
      'record-work',
      protocolCall('overlord_record_work', {
        projectId: 'project',
        objective: 'Work',
        summary: 'Done'
      }).body
    ],
    [
      'search',
      protocolCall('overlord_search_missions', {
        reference: 'kb-feature:example',
        projectId: 'project',
        workspaceId: 'workspace',
        limit: 50,
        cursor: 'next'
      }).body
    ],
    [
      'update-objective',
      protocolCall('overlord_update_objective', {
        objectiveId: 'coo:1.abcd',
        agent: 'codex',
        title: 'Updated',
        expectedRevision: 1
      }).body
    ]
  ];
  for (const [command, body] of cases) {
    for (const key of [...Object.keys(body.flags ?? {}), ...Object.keys(body.fileInputs ?? {})]) {
      assert.ok(PROTOCOL_FLAGS[command]?.includes(key), `Hosted MCP sent ${command} ${key}`);
    }
  }
});

test('MCP mission creation requires explicit project or unassigned-project intent', () => {
  const create = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_create_mission'
  );
  assert.ok(create);
  const properties = create.inputSchema.properties as Record<string, { description: string }>;
  assert.ok(properties.projectId);
  assert.ok(properties.unassignedToProject);
  assert.ok(properties.reasoningEffort);
  assert.match(properties.projectId.description, /Required unless unassignedToProject/);
  assert.match(properties.unassignedToProject.description, /intentionally create/);
  assert.match(create.description, /omission of both is rejected/);
});

test('MCP search compact and full detail modes preserve navigation semantics', () => {
  const full = {
    version: 3,
    entityCounts: { mission: 1, objective: 3, delivery: 0, event: 0 },
    results: [
      {
        id: 'mission-1',
        matches: [
          ...Array.from({ length: 3 }, (_, index) => ({
            id: `objective-${index}`,
            displayId: `coo:789.${index}`,
            entityType: 'objective',
            snippet: 'needle',
            matchedTerms: ['needle'],
            createdAt: '2026-08-19T00:00:00.000Z',
            updatedAt: '2026-08-19T00:00:00.000Z'
          }))
        ]
      }
    ]
  };
  const compact = compactSearchResponse(full) as typeof full;
  assert.equal(compact.version, 3);
  assert.equal(full.version, 3);
  assert.equal(compact.entityCounts.objective, 3);
  for (const result of compact.results) {
    assert.ok(result.matches.length <= 2);
    for (const match of result.matches) {
      assert.ok('id' in match);
      assert.ok('displayId' in match);
      assert.equal('snippet' in match, false);
      assert.equal('matchedTerms' in match, false);
      assert.equal('createdAt' in match, false);
      assert.equal('updatedAt' in match, false);
    }
  }
  for (const result of full.results)
    for (const match of result.matches) assert.ok('snippet' in match);
});

test('a missing widget build fails resources/read loudly', () => {
  assert.deepEqual(hostedMcpWidgetResources.map(resource => resource.uri).sort(), [
    'ui://overlord/action-items.html',
    'ui://overlord/file-changes.html',
    'ui://overlord/mission-cards.html',
    'ui://overlord/objective-queue.html',
    'ui://overlord/project-missions.html',
    'ui://overlord/project-selector.html'
  ]);
  for (const resource of hostedMcpWidgetResources) {
    assert.throws(
      () => readHostedMcpWidget(resource.uri, { distDirs: [] }),
      /widgets are not built/
    );
  }
});

test('built hosted MCP widgets are single self-contained files', t => {
  const dist = path.join(repoRoot, 'packages', 'mcp-ui', 'dist');
  if (!existsSync(path.join(dist, 'manifest.json'))) {
    t.skip('packages/mcp-ui is not built (yarn workspace @overlord/mcp-ui build)');
    return;
  }
  const built = readHostedMcpWidget('ui://overlord/mission-cards.html', { distDirs: [dist] });
  assert.ok(built);
  assert.match(built.text, /^<!doctype html>/i);
  assert.doesNotMatch(built.text, /<script\b[^>]*\bsrc\s*=/i, 'no external script');
  assert.doesNotMatch(
    built.text,
    /<link\b[^>]*\brel\s*=\s*["']?stylesheet/i,
    'no external stylesheet'
  );
  assert.doesNotMatch(built.text, /<iframe/i);
  assert.match(built.text, /ui\/initialize/, 'speaks the MCP Apps handshake');
});

test('overlord_list_project_statuses is a read-only project-scoped discovery tool', () => {
  const tool = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_list_project_statuses'
  );
  assert.ok(tool, 'the hosted catalog exposes project status discovery');
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.required, ['projectId']);
  // `workspaceId` is optional and only ever narrows an ambiguous project name.
  assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), ['projectId', 'workspaceId']);

  // Board column names vary per project; the type vocabulary does not. Both
  // facts have to be in the description or a model will filter on a name.
  assert.match(tool.description, /per project/);
  assert.match(tool.description, /draft, next, execute, review, complete, blocked, cancelled/);

  const search = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_search_missions'
  );
  assert.ok(search);
  const properties = search.inputSchema.properties as Record<string, { description: string }>;
  const status = properties.status;
  assert.match(status.description, /status TYPES/);
  assert.match(status.description, /not accepted here/);
  assert.deepEqual(Object.keys(properties).sort(), [
    'cursor',
    'dateField',
    'detail',
    'entityTypes',
    'from',
    'limit',
    'matchesPerResult',
    'objectiveStates',
    'projectId',
    'query',
    'reference',
    'resourceKey',
    'status',
    'to',
    'workspaceId'
  ]);
  // Exact-reference mode (v155) is the only search that can prove absence.
  assert.match(properties.reference.description, /Requires projectId/);
  assert.match(properties.reference.description, /complete: true/);
  assert.match(search.description, /never prove that no mission/);
  // The project filter takes the reference the user actually said (coo:781);
  // an ambiguous name is a question for the user, not a rejected argument.
  assert.match(properties.projectId.description, /slug, or the project name/);
  assert.match(properties.projectId.description, /project_selection_required/);
  assert.match(properties.workspaceId.description, /narrows an ambiguous projectId/);
  assert.match(properties.dateField.description, /dueDatetime/);
  assert.match(search.description, /authorized workspaces/);
  assert.match(search.description, /Artifacts are not indexed/);
  assert.match(search.description, /matching objectives and deliveries/);
  assert.deepEqual((properties.detail as unknown as { enum: string[] }).enum, ['compact', 'full']);
});

test('PM-management MCP tools preserve the protocol contracts', () => {
  const addObjectives = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_add_objectives'
  );
  assert.ok(addObjectives);
  const objectiveItems = (addObjectives.inputSchema.properties as Record<string, any>).objectives
    .items.properties;
  assert.deepEqual(Object.keys(objectiveItems).sort(), [
    'agent',
    'autoAdvance',
    'instructions',
    'model',
    'resourceKey',
    'summary',
    'title'
  ]);
  assert.match(objectiveItems.model.description, /Requires agent/);
  // The summary is presentation for people, never part of the agent context (ADR 0059, 0083).
  assert.match(objectiveItems.summary.description, /never sent to the executing agent/);
  assert.match(
    objectiveItems.instructions.description,
    /complete brief the executing agent receives/
  );

  const deliveries = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_list_deliveries'
  );
  assert.ok(deliveries);
  assert.equal(deliveries.annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(deliveries.inputSchema.properties ?? {}).sort(), [
    'missionId',
    'objectiveId'
  ]);
  assert.match(deliveries.description, /human-action/);
  assert.match(deliveries.description, /raw delivery payloads/);

  const launch = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_launch_objective'
  );
  assert.ok(launch);
  assert.equal(launch.annotations?.readOnlyHint, false);
  assert.deepEqual(launch.inputSchema.required, ['objectiveId']);
  assert.deepEqual(Object.keys(launch.inputSchema.properties ?? {}).sort(), [
    'agent',
    'coordinate',
    'coordinatorKey',
    'executionTargetId',
    'model',
    'notifications',
    'objectiveId',
    'operationId',
    'reasoningEffort',
    'sessionKey'
  ]);
  assert.match(launch.description, /does not attach you/);
  assert.match(launch.description, /never resumes a queue/);

  const batch = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_launch_objectives'
  );
  assert.ok(batch);
  assert.equal(batch.annotations?.readOnlyHint, false);
  assert.deepEqual(batch.inputSchema.required, ['missionId', 'objectives']);
  const targets = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_list_execution_targets'
  );
  assert.ok(targets);
  assert.equal(targets.annotations?.readOnlyHint, true);

  const reorder = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_reorder_objectives'
  );
  assert.ok(reorder);
  assert.equal(reorder.annotations?.readOnlyHint, false);
  assert.deepEqual(reorder.inputSchema.required, ['missionId', 'orderedObjectiveIds']);
  assert.match(reorder.description, /every draft and submitted objective UUID/);

  for (const [name, listProperty] of [
    ['overlord_delete_missions', 'missionIds'],
    ['overlord_delete_objectives', 'objectiveIds']
  ] as const) {
    const tool = hostedMcpToolDefinitions.find(definition => definition.name === name);
    assert.ok(tool, `${name} is published`);
    assert.equal(tool.annotations?.destructiveHint, true);
    assert.deepEqual(tool.inputSchema.required, [listProperty, 'confirm']);
    assert.equal((tool.inputSchema.properties as Record<string, any>).confirm.type, 'boolean');
    assert.match(tool.description, /affirmative response/);
  }
});

test('Run Queue MCP tools map arguments to Protocol flags and retain the compact read shape', () => {
  const list = protocolCall('overlord_list_run_queues', {
    projectId: 'project-ref',
    objectiveId: 'coo:802.rjay',
    missionId: 'coo:802',
    queue: 'Priority'
  });
  assert.equal(list.subcommand, 'run-queue');
  assert.deepEqual(list.body, {
    flags: {
      '--project-id': 'project-ref',
      '--objective-id': 'coo:802.rjay',
      '--mission-id': 'coo:802',
      '--queue': 'Priority'
    }
  });

  const reorder = protocolCall('overlord_reorder_run_queue', {
    queue: 'Priority',
    orderedObjectives: ['entry-id', 'objective-id', 'coo:802.rjay'],
    projectId: 'project-ref'
  });
  assert.equal(reorder.subcommand, 'reorder-run-queue');
  assert.deepEqual(reorder.body, {
    flags: {
      '--queue': 'Priority',
      '--ordered-entries-file': true,
      '--project-id': 'project-ref'
    },
    fileInputs: {
      '--ordered-entries-file': JSON.stringify(['entry-id', 'objective-id', 'coo:802.rjay'])
    }
  });

  const front = protocolCall('overlord_queue_objective', {
    objectiveId: 'coo:802.rjay',
    queue: 'Priority',
    front: true
  });
  assert.equal(front.subcommand, 'queue-objective');
  assert.deepEqual(front.body, {
    flags: {
      '--objective-id': 'coo:802.rjay',
      '--queue': 'Priority',
      '--front': true
    }
  });

  const positioned = protocolCall('overlord_queue_objective', {
    objectiveId: 'coo:802.rjay',
    position: 2
  });
  assert.deepEqual(positioned.body, {
    flags: { '--objective-id': 'coo:802.rjay', '--position': '2' }
  });

  assert.throws(
    () =>
      protocolCall('overlord_queue_objective', {
        objectiveId: 'coo:802.rjay',
        after: 'coo:802.qe54',
        front: true
      }),
    /Choose only one placement option/
  );

  const compact = compactRunQueueResponse({
    projectId: 'project-id',
    queues: [
      {
        id: 'queue-id',
        name: 'Run Queue',
        isDefault: true,
        paused: false,
        position: 1,
        running: null,
        entries: [
          {
            id: 'entry-id',
            position: 1,
            state: 'waiting',
            objectiveId: 'objective-id',
            objectiveDisplayId: 'coo:802.rjay',
            objectiveTitle: 'Queue support',
            missionId: 'mission-id',
            missionDisplayId: 'coo:802',
            missionTitle: 'Manage queues',
            blockedReason: null,
            waitingReason: 'mission_busy',
            waitingOnObjectiveId: 'sibling-id',
            waitingOnObjectiveDisplayId: 'coo:802.qe54',
            attemptCount: 0,
            assignedAgent: null,
            resourceKey: null,
            enqueuedAt: '2026-08-21T00:00:00.000Z',
            executionRequestId: null,
            executionRequest: null,
            diagnosticCode: null
          }
        ]
      }
    ]
  }) as Record<string, unknown>;
  assert.deepEqual(compact, {
    projectId: 'project-id',
    queues: [
      {
        id: 'queue-id',
        name: 'Run Queue',
        isDefault: true,
        paused: false,
        entries: [
          {
            position: 1,
            state: 'waiting',
            objectiveDisplayId: 'coo:802.rjay',
            objectiveTitle: 'Queue support',
            missionTitle: 'Manage queues',
            blockedReason: null,
            waitingReason: 'mission_busy',
            waitingOnObjectiveDisplayId: 'coo:802.qe54'
          }
        ]
      }
    ]
  });
});

test('Run Queue MCP catalog entries are readable and use the expected arguments', () => {
  const list = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_list_run_queues'
  );
  assert.ok(list);
  assert.equal(list.annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(list.inputSchema.properties ?? {}).sort(), [
    'detail',
    'missionId',
    'objectiveId',
    'projectId',
    'queue'
  ]);

  const reorder = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_reorder_run_queue'
  );
  assert.ok(reorder);
  assert.deepEqual(reorder.inputSchema.required, ['queue', 'orderedObjectives']);
  assert.match(reorder.description, /every live entry exactly once/);
  assert.match(reorder.description, /Running and dispatched entries cannot move/);
});

test('overlord_manage_run_queue dispatches each action to its Protocol subcommand', () => {
  const created = manageRunQueueProtocolCall({
    action: 'create',
    projectId: 'project-ref',
    name: 'Priority'
  });
  assert.equal(created.subcommand, 'create-run-queue');
  assert.deepEqual(created.body, {
    flags: { '--project-id': 'project-ref', '--name': 'Priority' }
  });

  const renamed = manageRunQueueProtocolCall({
    action: 'update',
    queue: 'Priority',
    projectId: 'project-ref',
    name: 'Hot path'
  });
  assert.equal(renamed.subcommand, 'update-run-queue');
  assert.deepEqual(renamed.body, {
    flags: { '--queue': 'Priority', '--project-id': 'project-ref', '--name': 'Hot path' }
  });

  const paused = manageRunQueueProtocolCall({
    action: 'update',
    queue: 'Priority',
    paused: true
  });
  assert.deepEqual(paused.body, { flags: { '--queue': 'Priority', '--pause': true } });

  const resumed = manageRunQueueProtocolCall({
    action: 'update',
    queue: 'Priority',
    paused: false
  });
  assert.deepEqual(resumed.body, { flags: { '--queue': 'Priority', '--resume': true } });

  const deleted = manageRunQueueProtocolCall({
    action: 'delete',
    queue: 'Priority',
    moveEntriesTo: 'Run Queue'
  });
  assert.equal(deleted.subcommand, 'delete-run-queue');
  assert.deepEqual(deleted.body, {
    flags: { '--queue': 'Priority', '--move-entries-to': 'Run Queue' }
  });

  const reordered = manageRunQueueProtocolCall({
    action: 'reorder_queues',
    projectId: 'project-ref',
    orderedQueues: ['Run Queue', 'Priority']
  });
  assert.equal(reordered.subcommand, 'reorder-project-run-queues');
  assert.deepEqual(reordered.body, {
    flags: {
      '--project-id': 'project-ref',
      '--ordered-queues-json': JSON.stringify(['Run Queue', 'Priority'])
    }
  });
});

test('overlord_manage_run_queue rejects missing arguments before calling Protocol', () => {
  assert.throws(() => manageRunQueueProtocolCall({}), /action is required/);
  assert.throws(
    () => manageRunQueueProtocolCall({ action: 'create' }),
    /action 'create' requires projectId/
  );
  assert.throws(
    () =>
      manageRunQueueProtocolCall({
        action: 'create',
        projectId: 'project-ref'
      }),
    /action 'create' requires name/
  );
  assert.throws(
    () => manageRunQueueProtocolCall({ action: 'update' }),
    /action 'update' requires queue/
  );
  assert.throws(
    () => manageRunQueueProtocolCall({ action: 'update', queue: 'Priority' }),
    /action 'update' requires name or paused/
  );
  assert.throws(
    () => manageRunQueueProtocolCall({ action: 'delete' }),
    /action 'delete' requires queue/
  );
  assert.throws(
    () => manageRunQueueProtocolCall({ action: 'reorder_queues' }),
    /action 'reorder_queues' requires projectId/
  );
  assert.throws(
    () =>
      manageRunQueueProtocolCall({
        action: 'reorder_queues',
        projectId: 'project-ref'
      }),
    /action 'reorder_queues' requires orderedQueues as an array of strings/
  );
  // retry_entry is an entry-level recovery action on the same tool: it needs an
  // address, and either an entry ref or an objective ref is enough.
  assert.throws(
    () => manageRunQueueProtocolCall({ action: 'retry_entry' }),
    /action 'retry_entry' requires entry or objectiveId/
  );
  const retried = manageRunQueueProtocolCall({
    action: 'retry_entry',
    objectiveId: 'coo:854.ycde'
  });
  assert.equal(retried.subcommand, 'retry-queue-entry');
  assert.equal(retried.body.flags?.['--objective-id'], 'coo:854.ycde');
  assert.throws(
    () => manageRunQueueProtocolCall({ action: 'archive' }),
    /Unsupported Run Queue action: archive/
  );
});

test('overlord_manage_run_queue is catalogued as an administrative write tool', () => {
  const manage = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_manage_run_queue'
  );
  assert.ok(manage);
  assert.equal(manage.annotations?.readOnlyHint, false);
  assert.deepEqual(manage.inputSchema.required, ['action']);
  assert.deepEqual(Object.keys(manage.inputSchema.properties ?? {}).sort(), [
    'action',
    'entry',
    'moveEntriesTo',
    'name',
    'objectiveId',
    'orderedQueues',
    'paused',
    'projectId',
    'queue'
  ]);
  assert.match(manage.description, /full-scope token/);
});

test('overlord_search_missions maps exact-reference mode to Protocol search --reference', () => {
  assert.equal(
    protocolCall('overlord_search_missions', { query: 'offline sync' }).compact,
    'search'
  );
  assert.deepEqual(
    protocolCall('overlord_search_missions', {
      reference: 'kb-feature:https://kb.test/main/0b9e7c1e-8f2a-4c4b-9a7e-2f1d3c4b5a69',
      projectId: 'Clear Comply',
      workspaceId: 'acme',
      cursor: 'abc',
      limit: 20.7,
      detail: 'full'
    }).body.flags,
    {
      '--reference': 'kb-feature:https://kb.test/main/0b9e7c1e-8f2a-4c4b-9a7e-2f1d3c4b5a69',
      '--project-id': 'Clear Comply',
      '--workspace-id': 'acme',
      '--cursor': 'abc',
      '--limit': '20'
    }
  );
  // Ranked filters are forwarded so Protocol rejects the combination, never dropped.
  assert.deepEqual(
    protocolCall('overlord_search_missions', {
      reference: 'kb-feature:x',
      projectId: 'p',
      query: 'q',
      status: 'draft',
      matchesPerResult: 2
    }).body.flags,
    {
      '--reference': 'kb-feature:x',
      '--project-id': 'p',
      '--query': 'q',
      '--status': 'draft',
      '--matches-per-result': '2'
    }
  );
});

test('MCP deliver and record-work pass missionSummary through to Protocol', () => {
  const missionSummary = {
    baseContentRevision: 3,
    headline: 'The export works.',
    summary: 'Tested, not deployed.',
    closeItems: [{ id: 'item-1', status: 'done', reason: 'Fixed here.' }]
  };
  const deliver = protocolCall('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'sess_x',
    summary: 'Delivered.',
    missionSummary
  }).body;
  assert.equal(deliver.flags?.['--mission-summary-file'], true);
  assert.deepEqual(JSON.parse(deliver.fileInputs!['--mission-summary-file']!), missionSummary);

  const without = protocolCall('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'sess_x',
    summary: 'Delivered.'
  }).body;
  assert.equal('--mission-summary-file' in (without.flags ?? {}), false);
  assert.equal(without.fileInputs, undefined);

  const recorded = protocolCall('overlord_record_work', {
    projectId: 'project',
    objective: 'Fixed it.',
    summary: 'Fixed it.',
    missionSummary: { headline: 'Fixed.', summary: 'Tested.' }
  }).body;
  assert.deepEqual(JSON.parse(recorded.fileInputs!['--mission-summary-file']!), {
    headline: 'Fixed.',
    summary: 'Tested.'
  });

  for (const [name, keys] of [
    [
      'overlord_deliver_session',
      ['baseContentRevision', 'baseEvidenceRevision', 'closeItems', 'headline', 'summary']
    ],
    ['overlord_record_work', ['baseContentRevision', 'closeItems', 'headline', 'summary']]
  ] as const) {
    const tool = hostedMcpToolDefinitions.find(definition => definition.name === name)!;
    const schema = (tool.inputSchema as { properties: Record<string, any> }).properties
      .missionSummary;
    assert.ok(schema, `${name} accepts missionSummary`);
    assert.deepEqual(Object.keys(schema.properties).sort(), keys);
    assert.deepEqual(schema.properties.closeItems.items.required, ['id', 'status', 'reason']);
  }
});

test('an MCP tool error keeps the conflict code and fresh baseline', () => {
  const baseline = { contentRevision: 2, headline: 'A landed.', summary: 'Tested.', openItems: [] };
  const result = toolErrorText(
    new ServiceError('The mission summary changed.', 'mission_summary_conflict', 409, {
      baseContentRevision: 1,
      missionSummary: baseline
    })
  );
  assert.equal(result.isError, true);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith('The mission summary changed.'));
  const parsed = JSON.parse(text.slice(text.indexOf('\n') + 1));
  assert.equal(parsed.code, 'mission_summary_conflict');
  assert.deepEqual(parsed.details.missionSummary, baseline);
  assert.equal(toolErrorText(new Error('plain')).content[0]!.text, 'plain');
});

test('local MCP item tools forward paging and closure payloads', async () => {
  const scope = { objectiveId: 'coo:1.abcd', sessionKey: 'session-key' };
  const read = await callLocalShimTool('overlord_mission_items', {
    ...scope,
    limit: 25,
    offset: 60
  });
  const argv = read.structuredContent.argv as string[];
  assert.equal(argv[1], 'mission-items');
  assert.equal(flagValue(argv, '--limit'), '25');
  assert.equal(flagValue(argv, '--offset'), '60');
  assert.equal(flagValue(argv, '--session-key'), scope.sessionKey);
  const closeItems = [{ id: 'item', status: 'done', reason: 'Verified' }];
  const close = await callLocalShimTool('overlord_close_items', { ...scope, closeItems });
  const closeArgv = close.structuredContent.argv as string[];
  assert.equal(closeArgv[1], 'close-items');
  assert.equal(flagValue(closeArgv, '--close-items-file'), '-');
  assert.deepEqual(
    JSON.parse(close.structuredContent.fileInputs['--close-items-file']),
    closeItems
  );
  for (const name of ['overlord_mission_items', 'overlord_close_items']) {
    const tool = hostedMcpToolDefinitions.find(tool => tool.name === name)!;
    assert.ok(tool);
    assert.ok((tool.inputSchema.required as string[]).includes('sessionKey'));
  }
});

test('MCP finalization tools carry only a caller-retained operationId (ADR 0075)', async () => {
  // Hosted: the caller's id travels unchanged; without one the handler invents none.
  const deliver = protocolCall('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'sess_x',
    summary: 'Delivered.',
    operationId: 'caller-op-0001'
  }).body;
  assert.equal(deliver.flags?.['--operation-id'], 'caller-op-0001');
  const deliverAgain = protocolCall('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'sess_x',
    summary: 'Delivered.',
    operationId: 'caller-op-0001'
  }).body;
  assert.deepEqual(deliverAgain, deliver, 'a repeated invocation sends the same retry identity');
  const anonymous = protocolCall('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'sess_x',
    summary: 'Delivered.'
  }).body;
  assert.equal('--operation-id' in (anonymous.flags ?? {}), false);

  const recorded = protocolCall('overlord_record_work', {
    projectId: 'project',
    objective: 'Fixed it.',
    summary: 'Fixed it.',
    operationId: 'caller-op-0002'
  }).body;
  assert.equal(recorded.flags['--operation-id'], 'caller-op-0002');
  const recordedAnonymous = protocolCall('overlord_record_work', {
    projectId: 'project',
    objective: 'Fixed it.',
    summary: 'Fixed it.'
  }).body;
  assert.equal('--operation-id' in recordedAnonymous.flags, false);

  for (const name of ['overlord_deliver_session', 'overlord_record_work']) {
    const tool = hostedMcpToolDefinitions.find(definition => definition.name === name)!;
    const properties = (tool.inputSchema as { properties: Record<string, any> }).properties;
    assert.equal(properties.operationId.type, 'string', `${name} exposes operationId`);
    assert.match(properties.operationId.description, /same value on every retry/);
    assert.equal((tool.inputSchema.required as string[]).includes('operationId'), false);
  }
  const receiptTool = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_delivery_receipt'
  );
  assert.ok(receiptTool);
  assert.equal(receiptTool.annotations?.readOnlyHint, true);

  // Local shim: forwards the caller's id; record-work without one is explicitly new work.
  const localDeliver = await callLocalShimTool('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'session-key',
    summary: 'Delivered.',
    operationId: 'caller-op-0003'
  });
  assert.equal(
    flagValue(localDeliver.structuredContent.argv as string[], '--operation-id'),
    'caller-op-0003'
  );
  const localRecord = await callLocalShimTool('overlord_record_work', {
    projectId: 'project',
    objective: 'Fixed it.',
    summary: 'Fixed it.'
  });
  const recordArgv = localRecord.structuredContent.argv as string[];
  assert.ok(recordArgv.includes('--new-operation'));
  assert.equal(recordArgv.includes('--operation-id'), false);
  const localReceipt = await callLocalShimTool('overlord_delivery_receipt', {
    operationId: 'caller-op-0003'
  });
  const receiptArgv = localReceipt.structuredContent.argv as string[];
  assert.equal(receiptArgv[1], 'delivery-receipt');
  assert.equal(flagValue(receiptArgv, '--operation-id'), 'caller-op-0003');
});

test('MCP narrow narrative tools address one delivery and carry a caller-retained operationId (ADR 0076)', async () => {
  const context = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_delivery_summary_context'
  )!;
  assert.equal(context.annotations?.readOnlyHint, true);
  const publish = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_publish_delivery_summary'
  )!;
  assert.equal(publish.annotations?.readOnlyHint, false);
  const required = publish.inputSchema.required as string[];
  for (const field of ['operationId', 'baseContentRevision', 'baseEvidenceRevision']) {
    assert.ok(required.includes(field), `${field} is required`);
  }
  assert.equal(
    'closeItems' in (publish.inputSchema as { properties: Record<string, unknown> }).properties,
    false,
    'publication writes only narrative'
  );

  const local = await callLocalShimTool('overlord_publish_delivery_summary', {
    missionId: 'coo:1',
    deliveryId: 'delivery-1',
    sessionKey: 'session-key',
    operationId: 'caller-pub-0001',
    baseContentRevision: 2,
    baseEvidenceRevision: 5,
    headline: 'Done.',
    summary: 'Tested.'
  });
  const argv = local.structuredContent.argv as string[];
  assert.equal(argv[1], 'publish-delivery-summary');
  assert.equal(flagValue(argv, '--operation-id'), 'caller-pub-0001');
  assert.equal(flagValue(argv, '--delivery-id'), 'delivery-1');
  assert.equal(flagValue(argv, '--connection-method'), 'mcp');
  assert.deepEqual(JSON.parse(flagValue(argv, '--payload-json')!), {
    baseContentRevision: 2,
    baseEvidenceRevision: 5,
    headline: 'Done.',
    summary: 'Tested.'
  });
  const read = await callLocalShimTool('overlord_delivery_summary_context', {
    missionId: 'coo:1',
    publicationId: 'publication-1'
  });
  const readArgv = read.structuredContent.argv as string[];
  assert.equal(readArgv[1], 'delivery-summary-context');
  assert.equal(flagValue(readArgv, '--publication-id'), 'publication-1');
  assert.equal(readArgv.includes('--session-key'), false);
});

test('MCP draft evidence tools carry a caller-retained batch id and never mint one (ADR 0078)', async () => {
  const update = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_update_session'
  )!;
  const updateProps = (update.inputSchema as { properties: Record<string, any> }).properties;
  assert.deepEqual(updateProps.reportDraft.required, [
    'operationId',
    'expectedRevision',
    'operations'
  ]);
  assert.match(
    updateProps.reportDraft.properties.operationId.description,
    /same value on every retry/
  );
  assert.equal((update.inputSchema.required as string[]).includes('summary'), false);
  const deliver = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_deliver_session'
  )!;
  const deliverDraft = (deliver.inputSchema as { properties: Record<string, any> }).properties
    .reportDraft;
  assert.deepEqual(deliverDraft.required, ['expectedRevision']);
  assert.equal('operationId' in deliverDraft.properties, false);
  const read = hostedMcpToolDefinitions.find(
    definition => definition.name === 'overlord_report_draft'
  );
  assert.ok(read);
  assert.equal(read.annotations?.readOnlyHint, true);

  const hosted = protocolCall('overlord_deliver_session', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'session-key',
    summary: 'Delivered.',
    reportDraft: { expectedRevision: 3 }
  }).body;
  assert.deepEqual(JSON.parse(hosted.fileInputs!['--report-draft-file']!), {
    expectedRevision: 3
  });

  const batch = {
    operationId: 'caller-batch-0001',
    expectedRevision: 0,
    operations: [{ op: 'upsert', entryId: 'r1', kind: 'known_risk', content: { text: 'x' } }]
  };
  const updateArgs = { objectiveId: 'coo:1.abcd', sessionKey: 'session-key', reportDraft: batch };
  const updateBody = protocolCall('overlord_update_session', updateArgs).body;
  assert.equal('--summary' in updateBody.flags, false);
  assert.deepEqual(JSON.parse(updateBody.fileInputs!['--report-draft-file']!), batch);
  const localUpdate = await callLocalShimTool('overlord_update_session', updateArgs);
  const updateArgv = localUpdate.structuredContent.argv as string[];
  assert.equal(updateArgv[1], 'update');
  assert.deepEqual(
    JSON.parse(localUpdate.structuredContent.fileInputs['--report-draft-file']),
    batch
  );
  assert.equal(updateArgv.includes('--summary'), false);
  const localRead = await callLocalShimTool('overlord_report_draft', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'session-key',
    includeWithdrawn: true
  });
  const readArgv = localRead.structuredContent.argv as string[];
  assert.equal(readArgv[1], 'report-draft');
  assert.ok(readArgv.includes('--include-withdrawn'));
});

test('project item MCP catalog and local flags preserve discovery filters', async () => {
  const tool = hostedMcpToolDefinitions.find(tool => tool.name === 'overlord_project_items')!;
  assert.ok(tool);
  assert.equal(tool.annotations?.readOnlyHint, true);
  const props = tool.inputSchema.properties as Record<string, any>;
  assert.equal(props.limit.default, 20);
  assert.equal(props.limit.maximum, 100);
  assert.equal(props.query.maxLength, 200);
  const result = await callLocalShimTool('overlord_project_items', {
    objectiveId: 'coo:1.abcd',
    sessionKey: 'key',
    kinds: ['risk', 'suggestion'],
    query: 'retry',
    paths: ['backend/services/retry.ts', 'cli/src/retry.ts'],
    includeOwnMission: true,
    limit: 9,
    offset: 20
  });
  const argv = result.structuredContent.argv as string[];
  assert.equal(argv[1], 'project-items');
  assert.equal(flagValue(argv, '--kind'), 'risk,suggestion');
  assert.equal(flagValue(argv, '--query'), 'retry');
  assert.equal(flagValue(argv, '--limit'), '9');
  assert.equal(flagValue(argv, '--offset'), '20');
  assert.ok(argv.includes('--include-own-mission'));
  assert.equal(flagValue(argv, '--path'), 'backend/services/retry.ts,cli/src/retry.ts');
});

test('local coordinator forwards a saved status cursor and wait budget to the CLI', async () => {
  const result = await callLocalShimTool('overlord_mission_status', {
    missionId: 'coo:42',
    cursor: 'saved-cursor',
    waitMs: 350
  });
  assert.deepEqual(result.structuredContent.argv, [
    'protocol',
    'mission-status',
    '--mission-id',
    'coo:42',
    '--cursor',
    'saved-cursor',
    '--wait-ms',
    '350'
  ]);
});

test('local connector preserves bounded-run selection and saved run identity', async () => {
  const preview = await callLocalShimTool('overlord_mission_run', {
    action: 'preview',
    missionId: 'coo:42',
    objectiveIds: ['first', 'second'],
    reviewAfter: ['first'],
    parallelism: 2
  });
  assert.deepEqual(preview.structuredContent.fileInputs, {
    '--objectives-file': '["first","second"]',
    '--reviews-file': '["first"]'
  });
  const resume = await callLocalShimTool('overlord_mission_run', {
    action: 'resume',
    missionId: 'coo:42',
    runId: 'saved-run',
    approveReview: 'first'
  });
  assert.equal(flagValue(resume.structuredContent.argv, '--run-id'), 'saved-run');
  assert.equal(flagValue(resume.structuredContent.argv, '--approve-review'), 'first');
});

test('connector keeps coordinator secrets off argv and passes successor selection', async () => {
  const missionId = 'coo:42';
  const opened = await callLocalShimTool('overlord_open_orchestration', {
    missionId,
    operationId: 'open_1'
  });
  assert.ok(opened.structuredContent.argv.includes('--return-coordinator-key'));
  const coordinatorKey = 'coord_' + 'x'.repeat(43);
  for (const name of ['overlord_launch_objectives', 'overlord_close_orchestration']) {
    const result = await callLocalShimTool(name, {
      missionId,
      coordinatorKey,
      objectives: [{ objectiveId: 'coo:42.abcd' }]
    });
    assert.equal(result.structuredContent.fileInputs['--coordinator-key-file'], coordinatorKey);
    assert.ok(!result.structuredContent.argv.join(' ').includes(coordinatorKey));
  }
  const optOut = await callLocalShimTool('overlord_launch_objectives', {
    missionId,
    coordinate: false,
    objectives: [{ objectiveId: 'coo:42.abcd' }]
  });
  assert.equal(flagValue(optOut.structuredContent.argv, '--coordinate'), 'false');
  const single = await callLocalShimTool('overlord_launch_objective', {
    objectiveId: 'coo:42.abcd',
    operationId: 'single-0001',
    coordinatorKey
  });
  assert.equal(single.structuredContent.fileInputs['--coordinator-key-file'], coordinatorKey);
  assert.equal(flagValue(single.structuredContent.argv, '--operation-id'), 'single-0001');
  const mailboxSuccessor = { previousSessionId: 'original', replaceLive: true };
  const attach = await callLocalShimTool('overlord_attach_session', {
    missionId,
    executionRequestId: 'launch',
    mailboxSuccessor
  });
  assert.equal(
    attach.structuredContent.fileInputs['--mailbox-successor-file'],
    JSON.stringify(mailboxSuccessor)
  );
});

test('connector forwards mailbox commands and keeps body text out of argv', async () => {
  const missionId = 'coo:42';
  const coordinatorKey = 'coord_' + 'x'.repeat(43);
  const body = '  line one\nline two  ';
  const sent = await callLocalShimTool('overlord_send_message', {
    missionId,
    coordinatorKey,
    operationId: 'one',
    to: 'worker',
    kind: 'question',
    body,
    needsReply: false
  });
  assert.equal(sent.structuredContent.argv[1], 'send-message');
  assert.equal(sent.structuredContent.fileInputs['--body-file'], body);
  assert.equal(sent.structuredContent.fileInputs['--coordinator-key-file'], coordinatorKey);
  assert.ok(!sent.structuredContent.argv.join(' ').includes('line one'));
  assert.equal(flagValue(sent.structuredContent.argv, '--needs-reply'), 'false');

  for (const [command, options] of [
    ['inbox', { waitMs: 200 }],
    ['ack', { messageIds: ['one'] }],
    ['thread', { threadId: 'worker' }],
    ['mission_status', {}]
  ] as const) {
    const result = await callLocalShimTool('overlord_' + command, {
      missionId,
      coordinatorKey,
      ...options
    });
    assert.equal(result.structuredContent.argv[1], command.replace('_', '-'));
    assert.equal(result.structuredContent.fileInputs['--coordinator-key-file'], coordinatorKey);
  }
});

test('local connector forwards an agent batch launch and target listing', async () => {
  const items = [{ objectiveId: 'coo:42.zzzz', executor: { kind: 'default' } }];
  const batch = await callLocalShimTool('overlord_launch_objectives', {
    missionId: 'coo:42',
    objectives: items,
    operationId: 'op-batch-0001'
  });
  assert.equal(batch.structuredContent.argv[1], 'launch-objectives');
  assert.equal(flagValue(batch.structuredContent.argv, '--mission-id'), 'coo:42');
  assert.equal(flagValue(batch.structuredContent.argv, '--operation-id'), 'op-batch-0001');
  assert.deepEqual(batch.structuredContent.fileInputs, {
    '--objectives-file': JSON.stringify(items)
  });
  const targets = await callLocalShimTool('overlord_list_execution_targets', {
    missionId: 'coo:42'
  });
  assert.deepEqual(targets.structuredContent.argv, [
    'protocol',
    'list-execution-targets',
    '--mission-id',
    'coo:42'
  ]);
});

test('agent catalog tool is read-only and supports workspace and project selection', () => {
  const tool = hostedMcpToolDefinitions.find(item => item.name === 'overlord_list_agent_catalog');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  const properties = tool.inputSchema.properties as Record<string, unknown>;
  assert.ok(properties.workspaceId);
  assert.ok(properties.projectId);
});

test('local MCP forwards catalog scope and creation reasoning', async () => {
  const catalog = await callLocalShimTool('overlord_list_agent_catalog', {
    workspaceId: 'ws-1',
    projectId: 'project'
  });
  assert.equal(flagValue(catalog.structuredContent.argv, '--workspace-id'), 'ws-1');
  assert.equal(flagValue(catalog.structuredContent.argv, '--project-id'), 'project');
  const created = await callLocalShimTool('overlord_create_mission', {
    projectId: 'project',
    objectiveInstructions: 'Work',
    agent: 'codex',
    model: 'model',
    reasoningEffort: 'high'
  });
  assert.equal(flagValue(created.structuredContent.argv, '--objective-reasoning-effort'), 'high');
});

test('overlord_update_objective passes expectedRevision through as a Protocol flag', () => {
  const body = protocolCall('overlord_update_objective', {
    objectiveId: 'cc:412.a',
    agent: 'codex',
    model: 'sol',
    reasoningEffort: 'high',
    expectedRevision: 4
  }).body;
  assert.deepEqual(body.flags, {
    '--objective-id': 'cc:412.a',
    '--objective-agent': 'codex',
    '--objective-model': 'sol',
    '--objective-reasoning-effort': 'high',
    '--expected-revision': '4'
  });
  assert.throws(
    () =>
      protocolCall('overlord_update_objective', {
        objectiveId: 'x',
        agent: 'codex',
        expectedRevision: 0
      }).body,
    /expectedRevision must be a positive integer/
  );
});

// ---- MCP Apps render tools (coo:1469.mv04) ------------------------------------------------
// The browser suite in packages/mcp-ui/e2e runs the built widgets in an ext-apps basic-host
// harness against the live endpoint; these checks hold without a browser or a build.

const RENDER_TOOL_RESOURCES: Record<string, string> = {
  overlord_render_mission_cards: 'ui://overlord/mission-cards.html',
  overlord_render_project_missions: 'ui://overlord/project-missions.html',
  overlord_render_human_action_items: 'ui://overlord/action-items.html',
  overlord_render_queue: 'ui://overlord/objective-queue.html'
};
const MCP_APP_MIME = 'text/html;profile=mcp-app';
const EMPTY_RESOURCE_CSP = { connectDomains: [], resourceDomains: [], frameDomains: [] };

async function rpcResult(
  method: string,
  params: Record<string, unknown> | undefined,
  ui: 'supported' | 'unsupported' | 'unknown'
): Promise<Record<string, any>> {
  const response = await dispatchMcpRequest(
    { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
    { ui, sessionId: null }
  );
  assert.ok(response && !('error' in response), `${method}: ${JSON.stringify(response)}`);
  return (response as { result: Record<string, any> }).result;
}

test('MCP Apps render tools: read-only, one MCP App resource each, empty CSP and a border', async t => {
  const previousDist = process.env.OVERLORD_MCP_UI_DIST;
  process.env.OVERLORD_MCP_UI_DIST = stubWidgetDist();
  t.after(() => {
    if (previousDist === undefined) delete process.env.OVERLORD_MCP_UI_DIST;
    else process.env.OVERLORD_MCP_UI_DIST = previousDist;
  });
  const { tools } = await rpcResult('tools/list', undefined, 'supported');
  const { resources } = await rpcResult('resources/list', undefined, 'supported');
  for (const [name, uri] of Object.entries(RENDER_TOOL_RESOURCES)) {
    const tool = tools.find((candidate: { name: string }) => candidate.name === name);
    assert.ok(tool, `${name} is listed`);
    assert.equal(tool._meta.ui.resourceUri, uri, `${name} links its widget`);
    // Only the standard key: ChatGPT reads `_meta.ui.resourceUri`.
    assert.equal(tool._meta['openai/outputTemplate'], undefined, `${name}: no legacy alias`);
    // ChatGPT requires the three hints as explicit booleans; render tools change nothing.
    assert.deepEqual(
      {
        readOnlyHint: tool.annotations.readOnlyHint,
        destructiveHint: tool.annotations.destructiveHint,
        openWorldHint: tool.annotations.openWorldHint
      },
      { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      name
    );
    assert.match(tool.description, /^Use this /);
    assert.equal(tool.outputSchema.type, 'object');

    const listed = resources.find((resource: { uri: string }) => resource.uri === uri);
    assert.ok(listed, `${uri} is in resources/list`);
    assert.equal(listed.mimeType, MCP_APP_MIME);
    assert.deepEqual(listed._meta.ui.csp, EMPTY_RESOURCE_CSP);
    assert.equal(listed._meta.ui.prefersBorder, true);

    const read = await rpcResult('resources/read', { uri }, 'supported');
    assert.equal(read.contents.length, 1, `${uri} is one document`);
    const [content] = read.contents;
    assert.equal(content.uri, uri);
    assert.equal(content.mimeType, MCP_APP_MIME);
    assert.deepEqual(content._meta.ui.csp, EMPTY_RESOURCE_CSP);
    assert.equal(content._meta.ui.prefersBorder, true);
    assert.match(content.text, /^<!doctype html>/i);
    assert.doesNotMatch(
      content.text,
      /<script\b[^>]*\bsrc\s*=\s*["']?https?:/i,
      `${uri} loads no remote script`
    );
  }
});

test('without the UI extension the render tools keep their schemas and lose only the UI link', async () => {
  const supported = (await rpcResult('tools/list', undefined, 'supported')).tools;
  const unsupported = (await rpcResult('tools/list', undefined, 'unsupported')).tools;
  const unknown = (await rpcResult('tools/list', undefined, 'unknown')).tools;
  assert.deepEqual(
    unsupported.map((tool: { name: string }) => tool.name),
    supported.map((tool: { name: string }) => tool.name),
    'a text-only client sees the same tools'
  );
  for (const name of Object.keys(RENDER_TOOL_RESOURCES)) {
    const ui = supported.find((tool: { name: string }) => tool.name === name);
    const text = unsupported.find((tool: { name: string }) => tool.name === name);
    assert.equal(text._meta?.ui, undefined, `${name}: no UI link`);
    assert.equal(text._meta?.['openai/outputTemplate'], undefined, `${name}: no legacy alias`);
    assert.deepEqual(text.inputSchema, ui.inputSchema);
    assert.deepEqual(text.outputSchema, ui.outputSchema);
    assert.deepEqual(text.annotations, ui.annotations);
    // A client that sent no session keeps the UI metadata, as before detection.
    const kept = unknown.find((tool: { name: string }) => tool.name === name);
    assert.equal(kept._meta.ui.resourceUri, RENDER_TOOL_RESOURCES[name]);
  }
  assert.deepEqual((await rpcResult('resources/list', undefined, 'unsupported')).resources, []);
});

/** Claude may drop a tool result over roughly 150,000 characters before the view sees it. */
const HOST_RESULT_LIMIT = 150_000;

function oversizedCard(index: number): MissionCard {
  return {
    id: `m-${index}`,
    displayId: `cc:${index}`,
    title: `Mission ${index} ${'t'.repeat(300)}`,
    projectId: 'p-1',
    workspaceId: 'w-1',
    status: { id: 's-review', name: 'In Review', type: 'review' },
    boardPosition: index,
    statusEnteredAt: '2026-12-09T09:48:00.000Z',
    updatedAt: '2026-12-09T09:48:00.000Z',
    progress: { completed: 1, total: 40 },
    context: {
      kind: 'entered_status',
      objectiveKey: null,
      objectiveLabel: null,
      agent: null,
      since: '2026-12-09T09:48:00.000Z'
    },
    forYou: 0,
    openHumanActions: 0,
    openQuestions: 0,
    route: `/projects/p-1/missions/m-${index}`,
    url: null,
    objectives: Array.from({ length: 40 }, (_, position) => ({
      id: `o-${index}-${position}`,
      displayId: `cc:${index}.k${position}`,
      key: `k${position}`,
      label: `Objective ${position} ${'o'.repeat(200)}`,
      state: 'draft',
      position,
      agent: 'claude',
      model: 'opus-5.5',
      reasoningEffort: 'high',
      openQuestions: 0,
      queue: null,
      startedAt: null,
      completedAt: null
    }))
  };
}

function oversizedActionItem(index: number): ActionItem {
  return {
    id: `i-${index}`,
    kind: 'human_action',
    // Each field at its delivery-report maximum (action 280, detail 800, command 600, link 400).
    text: `Action ${index} ${'a'.repeat(260)}`,
    category: 'database',
    blocking: index % 2 === 0,
    reason: 'r'.repeat(800),
    command: 'c'.repeat(600),
    verify: 'v'.repeat(800),
    link: `https://example.test/${'l'.repeat(379)}`,
    options: null,
    allowsFreeText: null,
    answerable: null,
    notAnswerableReason: null,
    revision: 1,
    project: { id: 'p-1', name: 'Clear Comply', workspaceId: 'w-1' },
    mission: {
      id: 'm-1',
      displayId: 'cc:412',
      title: 'Wage finding exports',
      route: '/projects/p-1/missions/m-1',
      url: null
    },
    objective: { id: 'o-1', displayId: 'cc:412.p3ra', key: 'p3ra' },
    reportedAt: '2026-12-09T09:00:00.000Z'
  } as ActionItem;
}

function oversizedQueueEntry(index: number): QueueEntry {
  return {
    entryId: `e-${index}`,
    position: index + 1,
    state: 'waiting',
    blockedReason: null,
    waitingReason: null,
    waitingOnObjectiveDisplayId: null,
    objective: {
      id: `o-${index}`,
      displayId: `cc:412.k${index}`,
      key: `k${index}`,
      label: `Objective ${index} ${'l'.repeat(110)}`,
      state: 'submitted',
      revision: 4
    },
    mission: {
      id: 'm-1',
      displayId: 'cc:412',
      title: `Wage finding exports ${'m'.repeat(60)}`,
      route: '/projects/p-1/missions/m-1',
      url: null
    },
    settings: { agent: 'codex', model: 'sol', reasoningEffort: 'medium' },
    runSettings: null
  } as QueueEntry;
}

test('every render tool result, text and structured content together, stays under the host limit', async () => {
  const context = {
    webBaseUrl: 'https://app.example.test',
    now: () => new Date('2026-12-09T10:00:00.000Z')
  };
  const results: Record<string, { text: string; structuredContent: Record<string, unknown> }> = {};

  results.overlord_render_mission_cards = await renderMissionCards(
    { missionIds: Array.from({ length: 25 }, (_, index) => `m-${index}`) },
    context,
    async (_subcommand, body) => {
      const refs = body.flags?.['--mission-ids-json'];
      assert.ok(typeof refs === 'string');
      return {
        kind: 'mission_cards',
        source: 'ids',
        query: null,
        totalMatched: null,
        generatedAt: context.now().toISOString(),
        cards: (JSON.parse(refs) as string[]).map(ref => oversizedCard(Number(ref.slice(2)))),
        missing: []
      };
    }
  );

  const sections = (['review', 'execute', 'next'] as const).map(key => ({
    key,
    statusNames: [key],
    total: 400,
    offset: 0,
    missions: Array.from({ length: 100 }, (_, index) => oversizedCard(index)),
    nextOffset: 100,
    order: 'Board order'
  }));
  results.overlord_render_project_missions = await renderProjectMissions(
    { projectId: 'p-1' },
    context,
    async () =>
      ({
        kind: 'project_missions',
        project: {
          id: 'p-1',
          name: 'Clear Comply',
          workspaceId: 'w-1',
          route: '/projects/p-1',
          url: null
        },
        sections,
        excluded: [],
        generatedAt: '2026-12-09T10:00:00.000Z'
      }) as ProjectMissionsView
  );

  const actionItemsView = (count: number) => async () =>
    ({
      kind: 'human_action_items',
      scope: { kind: 'all', label: 'all projects' },
      filter: 'all',
      counts: { all: count, blocking: count / 2, questions: 0 },
      items: Array.from({ length: count }, (_, index) => oversizedActionItem(index)),
      total: count,
      offset: 0,
      limit: count,
      nextOffset: null,
      requestsIncluded: true,
      generatedAt: '2026-12-09T10:00:00.000Z'
    }) as ActionItemsView;
  // The default page (25) and the largest (100), every field at its maximum.
  results['overlord_render_human_action_items (25)'] = await renderHumanActionItems(
    {},
    context,
    actionItemsView(25)
  );
  results.overlord_render_human_action_items = await renderHumanActionItems(
    {},
    context,
    async () =>
      ({
        kind: 'human_action_items',
        scope: { kind: 'all', label: 'all projects' },
        filter: 'all',
        counts: { all: 100, blocking: 50, questions: 0 },
        items: Array.from({ length: 100 }, (_, index) => oversizedActionItem(index)),
        total: 100,
        offset: 0,
        limit: 100,
        nextOffset: null,
        requestsIncluded: true,
        generatedAt: '2026-12-09T10:00:00.000Z'
      }) as ActionItemsView
  );

  results.overlord_render_queue = await renderObjectiveQueue(
    {},
    context,
    async () =>
      ({
        kind: 'objective_queue',
        scope: { kind: 'all', label: 'all projects' },
        queues: Array.from({ length: 4 }, (_, queueIndex) => ({
          queueId: `q-${queueIndex}`,
          name: `Queue ${queueIndex}`,
          isDefault: queueIndex === 0,
          paused: false,
          missionDisplayId: null,
          project: { id: `p-${queueIndex}`, name: 'Clear Comply', workspaceId: 'w-1' },
          entries: Array.from({ length: 150 }, (_, index) =>
            oversizedQueueEntry(queueIndex * 150 + index)
          ),
          canEditSettings: true,
          canManageQueue: true
        })),
        catalogs: { 'w-1': { agents: [] } },
        total: 600,
        truncated: false,
        generatedAt: '2026-12-09T10:00:00.000Z'
      }) as ObjectiveQueueView
  );

  for (const [name, result] of Object.entries(results)) {
    // What a host receives: the text block plus the structured content.
    const wire = JSON.stringify({
      content: [{ type: 'text', text: result.text }],
      structuredContent: result.structuredContent
    });
    assert.ok(wire.length < HOST_RESULT_LIMIT, `${name}: ${wire.length} characters`);
    assert.ok(result.text.length > 0, `${name}: standalone text`);
  }
  // Nothing is dropped silently: each oversized view says it was cut or pages on.
  const cards = results.overlord_render_mission_cards.structuredContent as {
    cards: unknown[];
    missing: unknown[];
  };
  assert.equal(cards.cards.length + cards.missing.length, 25);
  const queue = results.overlord_render_queue.structuredContent as { truncated: boolean };
  assert.equal(queue.truncated, true);
  const actions = results.overlord_render_human_action_items.structuredContent as {
    items: unknown[];
    nextOffset: number | null;
  };
  assert.ok(actions.items.length < 100, 'the largest page is cut to fit');
  assert.equal(actions.nextOffset, actions.items.length, 'and pages on from where it stopped');
  assert.match(results.overlord_render_human_action_items.text, /call again with offset/);
});
