import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * MCP Apps widget resources (`ui://overlord/*`, `text/html;profile=mcp-app`).
 *
 * The HTML is built by `packages/mcp-ui` (`yarn workspace @overlord/mcp-ui build`): one
 * self-contained file per widget with scripts and styles inlined, so the resource CSP
 * stays empty. This module only serves those files. It finds them in, in order:
 * `OVERLORD_MCP_UI_DIST`, `packages/mcp-ui/dist` (source checkout), and `mcp-ui/` beside
 * the bundled server (`backend/mcp-ui`, staged by `backend/scripts/build-server.mjs`).
 * When no built file is found, `resources/read` fails with a "widgets are not built" error.
 */

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export type WidgetResource = {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  _meta: Record<string, unknown>;
};

const RESOURCE_CSP = {
  connectDomains: [],
  resourceDomains: [],
  frameDomains: []
};

type WidgetDefinition = Pick<WidgetResource, 'uri' | 'name' | 'description'> & {
  /** The built file in the `@overlord/mcp-ui` dist directory. */
  file: string;
};

const widgetDefinitions: WidgetDefinition[] = [
  {
    uri: 'ui://overlord/mission-cards.html',
    name: 'Overlord mission cards',
    description:
      'Mission cards: status, live context and objective progress, expanding to objectives. Rendered by overlord_render_mission_cards.',
    file: 'mission-cards.html'
  },
  {
    uri: 'ui://overlord/project-missions.html',
    name: 'Overlord project missions',
    description:
      'One project board stacked as review, executing and next missions. Rendered by overlord_render_project_missions.',
    file: 'project-missions.html'
  },
  {
    uri: 'ui://overlord/action-items.html',
    name: 'Overlord human action items',
    description:
      'What needs a person: open human actions and agent questions, with share-to-chat selection, confirm-then-resolve, Undo and answers. Rendered by overlord_render_human_action_items.',
    file: 'action-items.html'
  },
  {
    uri: 'ui://overlord/objective-queue.html',
    name: 'Overlord objective queue',
    description:
      'Queued objective executions in authoritative order, with inline agent, model and thinking menus, reorder and remove. Rendered by overlord_render_queue.',
    file: 'objective-queue.html'
  },
  {
    uri: 'ui://overlord/file-changes.html',
    name: 'Overlord delivery result',
    description:
      'A delivery in plain language: that it landed, what happened to the mission summary, the report and changed files, with identifiers and the agent instruction tucked away. Rendered by overlord_deliver_session and overlord_record_work.',
    file: 'delivery-result.html'
  },
  {
    uri: 'ui://overlord/project-selector.html',
    name: 'Overlord project selector',
    description:
      'The resolved project (name, id, the checkout it resolved through, other linked projects), or the candidates to choose from when a name matches in several workspaces. Rendered by overlord_resolve_project.',
    file: 'project-selector.html'
  }
];

/** Where built widget files may live, most specific first. */
export function defaultWidgetDistDirs(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fromEnv = process.env.OVERLORD_MCP_UI_DIST?.trim();
  return [
    ...(fromEnv ? [path.resolve(fromEnv)] : []),
    path.resolve(here, '..', 'packages', 'mcp-ui', 'dist'),
    path.resolve(here, '..', 'mcp-ui')
  ];
}

export const hostedMcpWidgetResources: WidgetResource[] = widgetDefinitions.map(widget => ({
  uri: widget.uri,
  name: widget.name,
  description: widget.description,
  mimeType: MCP_APP_MIME_TYPE,
  _meta: { ui: { csp: RESOURCE_CSP, prefersBorder: true } }
}));

const builtFileCache = new Map<string, { mtimeMs: number; text: string }>();

function readBuiltWidget(file: string, dirs: string[]): string | null {
  for (const dir of dirs) {
    const candidate = path.join(dir, file);
    let mtimeMs: number;
    try {
      const stats = statSync(candidate);
      if (!stats.isFile()) continue;
      mtimeMs = stats.mtimeMs;
    } catch {
      continue;
    }
    const cached = builtFileCache.get(candidate);
    if (cached && cached.mtimeMs === mtimeMs) return cached.text;
    const text = readFileSync(candidate, 'utf8');
    builtFileCache.set(candidate, { mtimeMs, text });
    return text;
  }
  return null;
}

/** Returns null for an unknown URI; throws when the widget build is missing. */
export function readHostedMcpWidget(
  uri: string,
  options: { distDirs?: string[] } = {}
): (WidgetResource & { text: string }) | null {
  const widget = widgetDefinitions.find(candidate => candidate.uri === uri);
  if (!widget) return null;
  const resource = hostedMcpWidgetResources.find(candidate => candidate.uri === uri);
  if (!resource) return null;
  const text = readBuiltWidget(widget.file, options.distDirs ?? defaultWidgetDistDirs());
  if (text === null) {
    throw new Error('Overlord MCP widgets are not built. Run `yarn mcp-ui:build` on the server.');
  }
  return { ...resource, text };
}
