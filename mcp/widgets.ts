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
 * When no built file is found the resource falls back to the inline page below, so a
 * backend that skipped the widget build still answers `resources/read`.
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
  title: string;
  /** The built file in the `@overlord/mcp-ui` dist directory. */
  file: string;
};

const widgetDefinitions: WidgetDefinition[] = [
  {
    uri: 'ui://overlord/mission-cards.html',
    name: 'Overlord mission cards',
    description:
      'Mission cards: status, live context and objective progress, expanding to objectives. Rendered by overlord_render_mission_cards.',
    title: 'Missions',
    file: 'mission-cards.html'
  },
  {
    uri: 'ui://overlord/project-missions.html',
    name: 'Overlord project missions',
    description:
      'One project board stacked as review, executing and next missions. Rendered by overlord_render_project_missions.',
    title: 'Project missions',
    file: 'project-missions.html'
  },
  {
    uri: 'ui://overlord/action-items.html',
    name: 'Overlord human action items',
    description:
      'What needs a person: open human actions and agent questions, with share-to-chat selection, confirm-then-resolve, Undo and answers. Rendered by overlord_render_human_action_items.',
    title: 'For you',
    file: 'action-items.html'
  },
  {
    uri: 'ui://overlord/objective-queue.html',
    name: 'Overlord objective queue',
    description:
      'Queued objective executions in authoritative order, with inline agent, model and thinking menus, reorder and remove. Rendered by overlord_render_queue.',
    title: 'Objective queue',
    file: 'objective-queue.html'
  },
  {
    uri: 'ui://overlord/file-changes.html',
    name: 'Overlord file-change viewer',
    description: 'Renders delivery details and the paths changed during the objective.',
    title: 'Delivery details',
    file: 'structured-result.html'
  },
  {
    uri: 'ui://overlord/project-selector.html',
    name: 'Overlord project selector',
    description: 'Renders resolved project identity so a user can verify the selected project.',
    title: 'Project',
    file: 'structured-result.html'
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

function escapeForScript(value: string): string {
  return value.replace(/<\/script/gi, '<\\/script').replace(/</g, '\\u003c');
}

/**
 * The pre-package inline page, served only when the built widget file is missing (for
 * example a backend started without `yarn workspace @overlord/mcp-ui build`). It renders
 * the tool result as key/value text and makes no tool calls.
 */
export function legacyWidgetHtml(title: string): string {
  const safeTitle = escapeForScript(title);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
  body { margin: 0; padding: 12px; color: CanvasText; background: Canvas; }
  h1 { font-size: 15px; margin: 0 0 8px; } p { margin: 0 0 10px; color: color-mix(in srgb, CanvasText 70%, Canvas); font-size: 13px; }
  .item { border: 1px solid color-mix(in srgb, CanvasText 18%, Canvas); border-radius: 8px; margin: 6px 0; padding: 8px; }
  .label { font-size: 11px; color: color-mix(in srgb, CanvasText 65%, Canvas); text-transform: uppercase; letter-spacing: .04em; }
  .value { font-size: 13px; margin-top: 2px; overflow-wrap: anywhere; } pre { margin: 0; white-space: pre-wrap; font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; }
</style></head><body>
<h1>${safeTitle}</h1><p id="status">Waiting for Overlord data…</p><section id="content"></section>
<script>
  const content = document.getElementById('content'); const status = document.getElementById('status');
  function add(label, value) { const item = document.createElement('div'); item.className = 'item'; const key = document.createElement('div'); key.className = 'label'; key.textContent = label; const body = document.createElement('div'); body.className = 'value'; body.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2); item.append(key, body); content.append(item); }
  function render(data) { content.replaceChildren(); status.textContent = 'Overlord result'; if (!data || typeof data !== 'object') { add('Result', data); return; }
    const entries = Array.isArray(data) ? data : Object.entries(data); for (const entry of entries) { if (Array.isArray(entry) && entry.length === 2) add(entry[0], entry[1]); else add('Result', entry); }
  }
  const host = window.parent;
  const initializeId = 1;
  let initialized = false;
  window.addEventListener('message', event => {
    if (event.source !== host) return;
    const message = event.data;
    if (message?.jsonrpc !== '2.0') return;

    if (!initialized && message.id === initializeId && !message.method &&
        typeof message.result?.protocolVersion === 'string') {
      initialized = true;
      host.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
    }

    if (initialized && message.method === 'ui/notifications/tool-result') {
      render(message.params?.structuredContent);
    }
  }, { passive: true });

  host.postMessage({
    jsonrpc: '2.0',
    id: initializeId,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'Overlord', version: '1.0.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26'
    }
  }, '*');

  if (window.openai && window.openai.toolOutput) render(window.openai.toolOutput);
</script></body></html>`;
}

export const hostedMcpWidgetResources: WidgetResource[] = widgetDefinitions.map(widget => ({
  uri: widget.uri,
  name: widget.name,
  description: widget.description,
  mimeType: MCP_APP_MIME_TYPE,
  _meta: { ui: { csp: RESOURCE_CSP, prefersBorder: true } }
}));

/** Where a widget's HTML came from: the package build, or the inline fallback. */
export type WidgetSource = 'built' | 'fallback';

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

export function readHostedMcpWidget(
  uri: string,
  options: { distDirs?: string[] } = {}
): (WidgetResource & { text: string; source: WidgetSource }) | null {
  const widget = widgetDefinitions.find(candidate => candidate.uri === uri);
  if (!widget) return null;
  const resource = hostedMcpWidgetResources.find(candidate => candidate.uri === uri);
  if (!resource) return null;
  const built = readBuiltWidget(widget.file, options.distDirs ?? defaultWidgetDistDirs());
  return built !== null
    ? { ...resource, text: built, source: 'built' }
    : { ...resource, text: legacyWidgetHtml(widget.title), source: 'fallback' };
}
