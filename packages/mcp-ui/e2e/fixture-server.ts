/**
 * The Overlord side of the MCP Apps browser suite: the real hosted MCP endpoint
 * (`mcp/server.ts` `handleMcpPost`, so real tool metadata, UI capability detection, widget
 * resources, render projections and write tools) over a fresh SQLite database seeded through
 * the same repository and Protocol calls the backend tests use. Nothing is faked between the
 * widget and the database except authentication: the caller is the integration test
 * operator, as in `backend/mcp-ui-capability.test.ts`.
 *
 * It also serves the test host (`e2e/host`, adapted from the ext-apps basic-host) on one
 * origin and its sandbox proxy on a second origin, with basic-host's CSP header built from
 * the resource's `_meta.ui.csp`. Both listen on 127.0.0.1 only.
 *
 * Development and CI only. Build the widgets first (`yarn workspace @overlord/mcp-ui build`).
 */
import express from 'express';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');

export type Fixtures = {
  project: { id: string; name: string };
  /** One mission with three objectives, for the mission card. */
  cardMission: { id: string; displayId: string; objectiveDisplayIds: string[] };
  reviewMissionIds: string[];
  queue: {
    missionDisplayId: string;
    objectives: Array<{ id: string; displayId: string; label: string }>;
    agent: string;
    model: string;
    level: string;
    /** Another level of the same model, for a change made elsewhere. */
    otherLevel: string | null;
    /** Another model of the same agent with the same level, for a model change. */
    otherModel: { id: string; displayName: string } | null;
  };
  humanActions: Array<{ id: string; text: string; blocking: boolean }>;
  question: { requestId: string; text: string };
};

export type RecordedCall = { at: number; method: string; name: string | null; args: unknown };

export type FixtureServer = {
  origin: string;
  mcpUrl: string;
  hostUrl: (query: Record<string, string>) => string;
  fixtures: Fixtures;
  calls: RecordedCall[];
  /** Runs a Protocol subcommand as the operator (to make an item stale, bump a revision…). */
  protocol: (subcommand: string, flags: Record<string, string | boolean>) => Promise<unknown>;
  close: () => Promise<void>;
};

/** basic-host's `buildCspHeader` (examples/basic-host/serve.ts), for an empty or given CSP. */
function cspHeader(
  csp:
    | { connectDomains?: string[]; resourceDomains?: string[]; frameDomains?: string[] }
    | undefined
): string {
  const clean = (domains?: string[]) =>
    (domains ?? []).filter(domain => typeof domain === 'string' && !/[;\r\n'" ]/.test(domain));
  const resources = clean(csp?.resourceDomains).join(' ');
  const connect = clean(csp?.connectDomains).join(' ');
  const frames = clean(csp?.frameDomains).join(' ') || null;
  return [
    "default-src 'self' 'unsafe-inline'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${resources}`.trim(),
    `style-src 'self' 'unsafe-inline' blob: data: ${resources}`.trim(),
    `img-src 'self' data: blob: ${resources}`.trim(),
    `font-src 'self' data: blob: ${resources}`.trim(),
    `media-src 'self' data: blob: ${resources}`.trim(),
    `connect-src 'self' ${connect}`.trim(),
    `worker-src 'self' blob: ${resources}`.trim(),
    frames ? `frame-src ${frames}` : "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'"
  ].join('; ');
}

async function buildHost(outDir: string): Promise<void> {
  await build({
    configFile: false,
    root: path.join(here, 'host'),
    base: './',
    logLevel: 'warn',
    build: {
      outDir,
      emptyOutDir: true,
      target: 'es2022',
      reportCompressedSize: false,
      rollupOptions: {
        input: {
          harness: path.join(here, 'host', 'harness.html'),
          sandbox: path.join(here, 'host', 'sandbox.html')
        },
        onwarn(warning, warn) {
          if (warning.code === 'INVALID_ANNOTATION') return;
          warn(warning);
        }
      }
    }
  });
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

async function seed(): Promise<Fixtures> {
  const { seedDelivery } = await import('../../../backend/test-helpers.ts');
  const dbModule = await import('../../../backend/db.ts');
  const { createProject, createMission, listProjectStatuses, updateMission } =
    await import('../../../backend/repository.ts');
  const { runProtocolSubcommand } = await import('../../../backend/protocol.ts');
  const { readEffectiveAgentCatalog } = await import('../../../backend/agent-catalog.ts');
  const { buildDeliveryReport } = await import('../../core/service/delivery-report.ts');
  const { attachSession, askQuestion } = await import('../../core/service/protocol.ts');
  const client = dbModule.requireDatabaseClient();

  const project = await createProject({ name: 'Widget Fixtures' });
  const statuses = await listProjectStatuses(project.id);
  const statusOf = (type: string) => {
    const status = statuses.find(entry => entry.type === type);
    if (!status) throw new Error(`The fixture project has no ${type} status`);
    return status.id;
  };

  // Board: six in review (the widget shows the latest five), two executing, two next.
  const reviewMissionIds: string[] = [];
  for (let index = 1; index <= 6; index += 1) {
    const mission = await createMission({
      projectId: project.id,
      firstObjective: `Review work ${index}`
    });
    await updateMission(mission.id, {
      title: `Review mission ${index}`,
      statusId: statusOf('review')
    });
    reviewMissionIds.push(mission.id);
  }
  // Entered review a minute apart, mission 6 last, so "latest five" is deterministic.
  reviewMissionIds.forEach((missionId, index) => {
    dbModule.db
      .prepare('UPDATE missions SET status_entered_at = ? WHERE id = ?')
      .run(
        new Date(Date.now() - (reviewMissionIds.length - index) * 60_000).toISOString(),
        missionId
      );
  });
  for (const [type, titles] of [
    ['execute', ['Executing mission A', 'Executing mission B']],
    ['next', ['Next mission A', 'Next mission B']]
  ] as const) {
    for (const title of titles) {
      const mission = await createMission({
        projectId: project.id,
        firstObjective: `${title} work`
      });
      await updateMission(mission.id, { title, statusId: statusOf(type) });
    }
  }

  // A mission with three objectives for the mission card.
  const card = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--title': 'Card mission',
      '--objectives-json': JSON.stringify([
        // An agent on the first objective, so the card offers Launch (refused: no runner here).
        { instructions: 'Draft the export schema', agent: 'claude' },
        { instructions: 'Build the export job' },
        { instructions: 'Document the export' }
      ])
    }
  })) as { mission: { id: string; displayId: string }; objectives: Array<{ displayId: string }> };

  // Three queued objectives with catalog settings (auto-advance queues them).
  const catalog = await readEffectiveAgentCatalog(client, 'local-workspace');
  const leveled = catalog.agents
    .flatMap(agent => agent.models.map(model => ({ agent, model })))
    .find(({ agent, model }) => {
      if (model.reasoningOptions.length === 0) return false;
      const level = model.reasoningOptions[0];
      return agent.models.some(
        other => other.id !== model.id && level && other.reasoningOptions.includes(level)
      );
    });
  if (!leveled) throw new Error('The bundled catalog has no agent with two models sharing a level');
  const level = leveled.model.reasoningOptions[0]!;
  const other = leveled.agent.models.find(
    model => model.id !== leveled.model.id && model.reasoningOptions.includes(level)
  );
  const queueLabels = ['Queue first objective', 'Queue second objective', 'Queue third objective'];
  const queued = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--title': 'Queue mission',
      '--objectives-json': JSON.stringify(
        queueLabels.map(label => ({
          instructions: label,
          autoAdvance: true,
          agent: leveled.agent.key,
          model: leveled.model.id,
          reasoningEffort: level
        }))
      )
    }
  })) as { mission: { displayId: string }; objectives: Array<{ id: string; displayId: string }> };

  // Human actions from a delivery: one blocking, two not.
  const actionsMission = await createMission({
    projectId: project.id,
    firstObjective: 'Actions work'
  });
  const actions = [
    {
      action: 'Rotate the staging signing key',
      category: 'external_service',
      blocking: true,
      reason: 'The old key leaked in a log.',
      command: 'ovld keys rotate --env staging'
    },
    {
      action: 'Install Node 24 on the build runner',
      category: 'environment',
      reason: 'The native module is built for Node 24.'
    },
    { action: 'Confirm the export column order with finance', category: 'other' }
  ];
  const deliveredAt = new Date().toISOString();
  seedDelivery(dbModule.db, {
    workspaceId: actionsMission.workspaceId,
    projectId: project.id,
    missionId: actionsMission.id,
    objectiveId: actionsMission.objectives[0]!.id,
    summary: 'Delivered.',
    payload: {
      deliveryReport: buildDeliveryReport({
        summary: 'Delivered.',
        deliveryReport: { schemaVersion: 1, agentReport: { humanActions: actions } }
      })
    },
    deliveredAt
  });
  const items = await client.all<{ id: string; text: string }>(
    `SELECT id, text FROM mission_items WHERE mission_id = ? AND kind = 'human_action' ORDER BY text`,
    [actionsMission.id]
  );

  // An open choice question from an attached session (no live run, so not answerable here).
  const ctx = await dbModule.buildWebappServiceContextForWorkspace('local-workspace');
  const questionText = 'Which export format should finance get?';
  const questionMission = await createMission({
    projectId: project.id,
    firstObjective: 'Question work'
  });
  const attached = await attachSession({
    ctx: { ...ctx, source: 'protocol' },
    missionId: questionMission.id,
    objectiveId: questionMission.objectives[0]!.id,
    agentIdentifier: 'claude'
  });
  await askQuestion({
    ctx: { ...ctx, source: 'protocol' },
    missionId: questionMission.id,
    sessionKey: attached.sessionKey,
    question: questionText,
    options: [
      { optionId: 'csv', label: 'CSV', kind: 'option' },
      { optionId: 'xlsx', label: 'Excel', kind: 'option' }
    ],
    allowsFreeText: false
  });
  const request = await client.get<{ id: string }>(
    `SELECT id FROM agent_requests WHERE mission_id = ? AND deleted_at IS NULL`,
    [questionMission.id]
  );

  return {
    project: { id: project.id, name: project.name },
    cardMission: {
      id: card.mission.id,
      displayId: card.mission.displayId,
      objectiveDisplayIds: card.objectives.map(objective => objective.displayId)
    },
    reviewMissionIds,
    queue: {
      missionDisplayId: queued.mission.displayId,
      objectives: queued.objectives.map((objective, index) => ({
        id: objective.id,
        displayId: objective.displayId,
        label: queueLabels[index]!
      })),
      agent: leveled.agent.key,
      model: leveled.model.id,
      level,
      otherLevel: leveled.model.reasoningOptions.find(option => option !== level) ?? null,
      otherModel: other ? { id: other.id, displayName: other.displayName } : null
    },
    humanActions: items.map(item => ({
      id: item.id,
      text: item.text,
      blocking: actions.some(action => action.action === item.text && action.blocking === true)
    })),
    question: { requestId: request!.id, text: questionText }
  };
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const scratchRoot = process.env.OVERLORD_TMPDIR ?? path.join(repoRoot, '.overlord', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const tempDir = mkdtempSync(path.join(scratchRoot, 'mcp-apps-e2e-'));
  process.env.OVERLORD_WEBAPP_PUBLIC_URL ??= 'https://overlord.example.test';

  const { bootstrapIntegrationTestDb } = await import('../../../backend/test-helpers.ts');
  await bootstrapIntegrationTestDb({ sqlitePath: path.join(tempDir, 'webapp.sqlite') });
  const { handleMcpPost } = await import('../../../mcp/server.ts');
  const { runProtocolSubcommand } = await import('../../../backend/protocol.ts');

  const fixtures = await seed();
  const hostDist = path.join(tempDir, 'host');
  await buildHost(hostDist);

  const calls: RecordedCall[] = [];
  const hostApp = express();
  hostApp.use(express.json({ limit: '4mb' }));
  hostApp.post('/mcp', (req, res, next) => {
    const messages = Array.isArray(req.body) ? req.body : [req.body];
    for (const message of messages) {
      if (message && typeof message === 'object' && typeof message.method === 'string') {
        calls.push({
          at: Date.now(),
          method: message.method,
          name: typeof message.params?.name === 'string' ? message.params.name : null,
          args: message.params?.arguments ?? null
        });
      }
    }
    void handleMcpPost(req, res, next);
  });
  // Streamable HTTP: no server-initiated stream and no session deletion here.
  hostApp.all('/mcp', (_req, res) => void res.status(405).end());
  hostApp.get(
    '/sandbox.html',
    (_req, res) => void res.status(404).send('Sandbox is served on its own origin')
  );
  hostApp.use(express.static(hostDist));

  const sandboxApp = express();
  sandboxApp.get(['/', '/sandbox.html'], (req, res) => {
    let csp: Parameters<typeof cspHeader>[0];
    if (typeof req.query.csp === 'string') {
      try {
        csp = JSON.parse(req.query.csp);
      } catch {
        csp = undefined;
      }
    }
    res.setHeader('Content-Security-Policy', cspHeader(csp));
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(hostDist, 'sandbox.html'));
  });
  sandboxApp.use('/assets', express.static(path.join(hostDist, 'assets')));
  sandboxApp.use((_req, res) => void res.status(404).send('Only sandbox.html is served here'));

  const hostServer = createServer(hostApp);
  const sandboxServer = createServer(sandboxApp);
  const origin = await listen(hostServer);
  const sandboxOrigin = await listen(sandboxServer);

  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    hostUrl: query => {
      const url = new URL('/harness.html', origin);
      url.searchParams.set('server', `${origin}/mcp`);
      url.searchParams.set('sandbox', `${sandboxOrigin}/sandbox.html`);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      return url.href;
    },
    fixtures,
    calls,
    protocol: (subcommand, flags) => runProtocolSubcommand(subcommand as never, { flags }),
    close: async () => {
      await Promise.all([closeServer(hostServer), closeServer(sandboxServer)]);
      rmSync(tempDir, { recursive: true, force: true });
    }
  };
}

// `node --import tsx e2e/fixture-server.ts`: serve the fixtures for a manual look or a probe.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await startFixtureServer();
  const example = server.hostUrl({
    tool: 'overlord_render_queue',
    args: JSON.stringify({ projectId: server.fixtures.project.id }),
    ui: '1'
  });
  process.stdout.write(
    [
      `MCP endpoint: ${server.mcpUrl}`,
      `Fixtures: ${JSON.stringify(server.fixtures, null, 2)}`,
      `Example host: ${example}`,
      ''
    ].join('\n')
  );
  const stop = () => void server.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
