/**
 * MCP Inspector CLI probe of each render tool (coo:1469.mv04), against the live endpoint over
 * the seeded fixture database (`e2e/fixture-server.ts`).
 *
 * For each of the four render tools:
 *   1. `--app-info --advertise-apps`: as a UI client, the tool has an App whose resource is
 *      `text/html;profile=mcp-app`, with an empty CSP and `prefersBorder`. Exit 0.
 *   2. `--app-info` without `--advertise-apps`: a client that does not declare the UI
 *      extension gets no App (exit 2, `hasApp: false`).
 *   3. `tools/call` without the extension: exit 0, standalone text and structured content.
 *
 * The Inspector is not a dependency: it runs pinned through npx (CI), or set MCP_INSPECTOR to
 * another command prefix that ends in `--cli`. It needs Node ^22.23.4, ^24.22.1 or >=26.12.1.
 *
 *   yarn workspace @overlord/mcp-ui probe:inspector
 */
import { spawn } from 'node:child_process';

import { startFixtureServer } from './fixture-server.ts';

const INSPECTOR = (
  process.env.MCP_INSPECTOR ?? 'npx --yes @modelcontextprotocol/inspector@2.18.0 --cli'
)
  .split(' ')
  .filter(Boolean);
const MIME = 'text/html;profile=mcp-app';

type Probe = { status: number | null; stdout: string; stderr: string };

/** Runs the Inspector without blocking: the fixture server answers from this same process. */
function inspector(serverUrl: string, args: string[]): Promise<Probe> {
  const [command, ...prefix] = INSPECTOR;
  const child = spawn(
    command!,
    [
      ...prefix,
      '--transport',
      'http',
      '--server-url',
      serverUrl,
      '--connect-timeout',
      '15000',
      '--stored-auth-only',
      '--format',
      'json',
      ...args
    ],
    { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => (stdout += String(chunk)));
  child.stderr.on('data', chunk => (stderr += String(chunk)));
  const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
  return new Promise(resolve => {
    child.on('close', status => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function json(probe: Probe): any {
  const line = probe.stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(
      `Inspector printed no JSON (exit ${probe.status}): ${probe.stdout}\n${probe.stderr}`
    );
  }
}

const failures: string[] = [];
function check(ok: boolean, message: string): void {
  process.stdout.write(`${ok ? 'ok    ' : 'FAIL  '} ${message}\n`);
  if (!ok) failures.push(message);
}

const server = await startFixtureServer();
try {
  const { fixtures } = server;
  const tools: Array<[string, Record<string, unknown>, string]> = [
    [
      'overlord_render_mission_cards',
      { missionIds: [fixtures.cardMission.id] },
      'ui://overlord/mission-cards.html'
    ],
    [
      'overlord_render_project_missions',
      { projectId: fixtures.project.id },
      'ui://overlord/project-missions.html'
    ],
    [
      'overlord_render_human_action_items',
      { projectId: fixtures.project.id },
      'ui://overlord/action-items.html'
    ],
    [
      'overlord_render_queue',
      { projectId: fixtures.project.id },
      'ui://overlord/objective-queue.html'
    ]
  ];

  const initialize = await inspector(server.mcpUrl, ['--method', 'initialize']);
  check(initialize.status === 0, `initialize answers (exit ${initialize.status})`);

  for (const [name, args, uri] of tools) {
    const call = [
      '--method',
      'tools/call',
      '--tool-name',
      name,
      '--tool-args-json',
      JSON.stringify(args)
    ];

    const app = await inspector(server.mcpUrl, [...call, '--app-info', '--advertise-apps']);
    const info = app.status === 0 ? json(app).appInfo : null;
    check(
      app.status === 0 && info?.hasApp === true,
      `${name}: a UI client sees an App (exit ${app.status})`
    );
    if (info) {
      check(info.resourceUri === uri, `${name}: resource ${info.resourceUri}`);
      check(info.resourceMimeType === MIME, `${name}: MIME ${info.resourceMimeType}`);
      const csp = info.csp ?? {};
      const empty = ['connectDomains', 'resourceDomains', 'frameDomains'].every(
        key => !Array.isArray(csp[key]) || csp[key].length === 0
      );
      check(empty, `${name}: empty CSP ${JSON.stringify(csp)}`);
      check(info.prefersBorder === true, `${name}: prefersBorder ${info.prefersBorder}`);
    }

    const plain = await inspector(server.mcpUrl, [...call, '--app-info']);
    check(
      plain.status === 2,
      `${name}: a client without the UI extension gets no App (exit ${plain.status})`
    );

    const text = await inspector(server.mcpUrl, call);
    const result = text.status === 0 ? json(text).result : null;
    const firstText =
      result?.content?.find((block: { type: string }) => block.type === 'text')?.text ?? '';
    check(
      text.status === 0 && firstText.length > 0,
      `${name}: standalone text (exit ${text.status}, ${firstText.length} chars)`
    );
    check(Boolean(result?.structuredContent), `${name}: structured content`);
    check(
      JSON.stringify(result ?? {}).length < 150_000,
      `${name}: result under 150,000 characters`
    );
  }
} finally {
  await server.close();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} Inspector check(s) failed.`);
  process.exit(1);
}
process.stdout.write('\nEvery render tool passed the Inspector probe.\n');
process.exit(0);
