import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Browser, findChrome, type Page } from './cdp.ts';
import type { FixtureServer } from './fixture-server.ts';

/**
 * MCP Apps integration suite (coo:1469.mv04): every built widget runs in a test host built
 * on the ext-apps `AppBridge` exactly as the basic-host example wires it (double-iframe
 * sandbox on a second origin, CSP header from the resource metadata), against the real
 * hosted MCP endpoint over a seeded SQLite database. Covers resource metadata, capability
 * fallback, each widget's render and write paths with refusal and rollback, theme switching,
 * 390px and desktop widths, result size, the empty CSP, and the accessibility checks
 * (keyboard reachability, visible focus, accessible names, contrast, touch targets).
 *
 * Needs the widget build (`yarn workspace @overlord/mcp-ui build`) and a local Chrome or
 * Chromium (`CHROME_PATH` to choose one). Screenshots of every state land in
 * `$OVERLORD_TMPDIR/mcp-apps-e2e-screens` (or `MCP_APPS_SCREENSHOTS`).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, '..', 'dist');
const built = ['mission-cards', 'project-missions', 'action-items', 'objective-queue'].every(name =>
  existsSync(path.join(distDir, `${name}.html`))
);
const chrome = findChrome();
const skip = !built
  ? 'packages/mcp-ui is not built (yarn workspace @overlord/mcp-ui build)'
  : !chrome
    ? 'no Chrome or Chromium found (set CHROME_PATH)'
    : false;

// CI sets MCP_APPS_E2E_REQUIRED so a missing build or browser fails instead of skipping.
if (skip && process.env.MCP_APPS_E2E_REQUIRED) {
  throw new Error(`MCP Apps browser suite cannot run: ${skip}`);
}

const screensDir =
  process.env.MCP_APPS_SCREENSHOTS ??
  path.join(
    process.env.OVERLORD_TMPDIR ?? path.join(here, '..', '..', '..', '.overlord', 'tmp'),
    'mcp-apps-e2e-screens'
  );

const MIME = 'text/html;profile=mcp-app';
const EMPTY_CSP = { connectDomains: [], resourceDomains: [], frameDomains: [] };
/** Claude may drop a tool result over roughly 150,000 characters before the view sees it. */
const RESULT_CHARACTER_LIMIT = 150_000;

const RENDER_TOOLS = {
  overlord_render_mission_cards: 'ui://overlord/mission-cards.html',
  overlord_render_project_missions: 'ui://overlord/project-missions.html',
  overlord_render_human_action_items: 'ui://overlord/action-items.html',
  overlord_render_queue: 'ui://overlord/objective-queue.html'
} as const;
type RenderTool = keyof typeof RENDER_TOOLS;

let server: FixtureServer;
let browser: Browser;

/** DOM helpers available to every expression evaluated in the widget frame. */
const HELPERS = String.raw`
  const all = selector => Array.from(document.querySelectorAll(selector));
  const isVisible = el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const byLabel = label => all('[aria-label]').find(el => el.getAttribute('aria-label') === label) ?? null;
  const byText = (text, selector = 'button') =>
    all(selector).find(el => el.textContent.replace(/\s+/g, ' ').trim() === text) ?? null;
  const byTextStart = (text, selector = 'button') =>
    all(selector).find(el => el.textContent.replace(/\s+/g, ' ').trim().startsWith(text)) ?? null;
  const pageText = () => document.body.innerText;
  const setSelect = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
`;

type Mounted = {
  page: Page;
  /** Evaluates a function body in the widget frame (helpers in scope); returns its value. */
  w: <T = unknown>(body: string) => Promise<T>;
  /** Polls a widget-frame expression until truthy. */
  until: <T = unknown>(expression: string, what?: string) => Promise<T>;
  host: <T = unknown>(expression: string) => Promise<T>;
  events: (type?: string) => Promise<Array<{ type: string; params: any }>>;
  shot: (name: string) => Promise<void>;
};

async function widgetFrameId(page: Page): Promise<string> {
  const frame = (await page.frames()).find(candidate => candidate.depth === 2);
  if (!frame) throw new Error('The widget frame is not mounted yet');
  return frame.id;
}

async function mount(
  tool: RenderTool | string,
  args: Record<string, unknown>,
  {
    ui = true,
    theme = 'light',
    width = 1280,
    mobile = false,
    message = 'accept',
    fullscreen = true
  }: {
    ui?: boolean;
    theme?: 'light' | 'dark';
    width?: number;
    mobile?: boolean;
    message?: 'accept' | 'decline';
    fullscreen?: boolean;
  } = {}
): Promise<Mounted> {
  const page = await browser.newPage();
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await page.setViewport(width, mobile ? 844 : 900, { mobile });
  await page.goto(
    server.hostUrl({
      tool,
      args: JSON.stringify(args),
      ui: ui ? '1' : '0',
      theme,
      platform: mobile ? 'mobile' : 'web',
      message,
      fullscreen: fullscreen ? '1' : '0'
    })
  );
  const host = <T>(expression: string) => page.evaluate<T>(expression);
  await page.waitFor(`['mounted', 'text', 'failed'].includes(window.__host.phase)`, {
    what: 'the host to settle'
  });
  const error = await host<string | null>('window.__host.error');
  assert.equal(error, null, `host failed: ${error}`);
  const w = <T>(body: string) =>
    widgetFrameId(page).then(frameId =>
      page.evaluate<T>(`(async () => { ${HELPERS}\n${body}\n})()`, frameId)
    );
  const until = <T>(expression: string, what?: string) =>
    page.waitFor<T>(`(() => { ${HELPERS}\nreturn Boolean(${expression}); })()`, {
      frameId: () => widgetFrameId(page),
      what: what ?? expression
    });
  return {
    page,
    w,
    until,
    host,
    events: async type => {
      const events = await host<Array<{ type: string; params: any }>>('window.__host.events');
      return type ? events.filter(event => event.type === type) : events;
    },
    shot: async name => {
      mkdirSync(screensDir, { recursive: true });
      writeFileSync(path.join(screensDir, `${name}.png`), await page.screenshot());
    }
  };
}

/** Tool calls the widget made through the host since `since` (server-side record). */
function callsSince(since: number, name?: string) {
  return server.calls.filter(
    call => call.at >= since && call.method === 'tools/call' && (!name || call.name === name)
  );
}

type QueueEntryView = {
  entryId: string;
  objective: { id: string; displayId: string; label: string; revision: number };
  settings: { agent: string | null; model: string | null; reasoningEffort: string | null };
};

async function liveQueue(): Promise<QueueEntryView[]> {
  const view = (await server.protocol('objective-queue', {
    '--project-id': server.fixtures.project.id
  })) as { queues: Array<{ entries: QueueEntryView[] }> };
  return view.queues.flatMap(queue => queue.entries);
}

// ---- accessibility probes (run in the widget frame) --------------------------------------

/**
 * Text contrast: every visible element with its own text, against the composited
 * background behind it (ancestor backgrounds over the host page colour), with ancestor
 * opacity applied. Disabled controls are exempt (WCAG 1.4.3). Colours are resolved through a
 * canvas so oklch(), color-mix() and alpha all reduce to sRGB.
 */
const CONTRAST_PROBE = String.raw`
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = color => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, bottom) => {
    const a = top[3];
    return [0, 1, 2].map(i => top[i] * a + bottom[i] * (1 - a)).concat(1);
  };
  const lum = ([r, g, b]) => {
    const ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const ratio = (x, y) => { const [a, b] = [lum(x), lum(y)].sort((p, q) => q - p); return (a + 0.05) / (b + 0.05); };
  const base = HOST_BACKGROUND;
  const failures = [];
  let checked = 0;
  for (const el of all('body *')) {
    if (!isVisible(el)) continue;
    if (el.closest('[aria-hidden="true"], svg, [disabled], [aria-disabled="true"], .sr-only')) continue;
    const own = Array.from(el.childNodes).some(node => node.nodeType === 3 && node.textContent.trim() !== '');
    if (!own) continue;
    const chain = [];
    let opacity = 1;
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      opacity *= Number(style.opacity);
      chain.push(rgba(style.backgroundColor));
    }
    let background = base;
    for (const layer of chain.reverse()) background = over(layer, background);
    const style = getComputedStyle(el);
    const fg = rgba(style.color);
    const text = over([fg[0], fg[1], fg[2], fg[3] * opacity], background);
    const size = parseFloat(style.fontSize);
    const bold = Number(style.fontWeight) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const value = ratio(text, background);
    checked += 1;
    if (value < (large ? 3 : 4.5)) {
      failures.push({
        text: el.textContent.replace(/\s+/g, ' ').trim().slice(0, 60),
        ratio: Math.round(value * 100) / 100,
        color: style.color,
        background: 'rgb(' + background.slice(0, 3).map(Math.round).join(',') + ')'
      });
    }
  }
  return { checked, failures };
`;

type AxControl = { role: string; name: string };
const AX_CONTROL_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'textbox',
  'radio',
  'menuitem'
]);

/**
 * The widget's controls as Chrome's accessibility tree names them: the role and name a screen
 * reader announces (accname computation, labels and aria-* included), not the DOM text.
 */
async function axControls(m: Mounted): Promise<AxControl[]> {
  const frameId = await widgetFrameId(m.page);
  await m.page.send('Accessibility.enable');
  const { nodes } = await m.page.send<{
    nodes: Array<{ ignored?: boolean; role?: { value?: string }; name?: { value?: string } }>;
  }>('Accessibility.getFullAXTree', { frameId });
  return nodes
    .filter(node => !node.ignored && AX_CONTROL_ROLES.has(String(node.role?.value ?? '')))
    .map(node => ({ role: String(node.role?.value), name: String(node.name?.value ?? '').trim() }));
}

/** Interactive controls a keyboard user must reach, tagged with an index. */
const TAG_CONTROLS = String.raw`
  const controls = all('button, select, input, textarea, a[href], [tabindex]')
    .filter(el => isVisible(el) && !el.disabled && el.getAttribute('tabindex') !== '-1');
  controls.forEach((el, index) => el.setAttribute('data-e2e-control', String(index)));
  return controls.map(el => ({
    tag: el.tagName.toLowerCase(),
    type: el.getAttribute('type'),
    name: (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.textContent || '').replace(/\s+/g, ' ').trim()
  }));
`;

/**
 * Tabs from the first control through the widget with real key presses; every tagged control
 * must take focus, and each must show a focus indicator (outline or ring) while it has it.
 */
async function keyboardPass(m: Mounted) {
  const controls =
    await m.w<Array<{ tag: string; type: string | null; name: string }>>(TAG_CONTROLS);
  assert.ok(controls.length > 0, 'the widget has controls');
  await m.w(`all('[data-e2e-control="0"]')[0].focus(); return true;`);
  const reached = new Set<number>([0]);
  const unfocusedIndicator: string[] = [];
  for (let step = 0; step < controls.length + 3; step += 1) {
    await m.page.press('Tab');
    const state = await m
      .w<{ index: number | null; indicator: boolean } | null>(
        String.raw`
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      const outline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
      const ring = style.boxShadow && style.boxShadow !== 'none';
      const index = el.getAttribute('data-e2e-control');
      return { index: index === null ? null : Number(index), indicator: Boolean(outline || ring) };
    `
      )
      .catch(() => null);
    if (!state || state.index === null) continue;
    reached.add(state.index);
    if (!state.indicator)
      unfocusedIndicator.push(controls[state.index]!.name || controls[state.index]!.tag);
  }
  const missed = controls
    .map((control, index) => ({ ...control, index }))
    .filter(control => !reached.has(control.index));
  return { controls, missed, unfocusedIndicator };
}

/** Controls smaller than 44 by 44 CSS pixels (a checkbox counts its label as the target). */
const TOUCH_TARGET_PROBE = String.raw`
  const small = [];
  for (const el of all('button, select, input, a[href]')) {
    if (!isVisible(el) || el.disabled) continue;
    const target = el.matches('input[type="checkbox"], input[type="radio"]') && el.closest('label') ? el.closest('label') : el;
    const rect = target.getBoundingClientRect();
    if (rect.width < 44 || rect.height < 44) {
      small.push({
        name: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 50),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      });
    }
  }
  return small;
`;

const HOST_BACKGROUND = { light: '[255, 255, 255, 1]', dark: '[26, 26, 26, 1]' };

async function contrast(m: Mounted, theme: 'light' | 'dark') {
  return m.w<{ checked: number; failures: Array<Record<string, unknown>> }>(
    CONTRAST_PROBE.replace('HOST_BACKGROUND', HOST_BACKGROUND[theme])
  );
}

const project = () => server.fixtures.project.id;
const renderArgs = (tool: RenderTool): Record<string, unknown> =>
  tool === 'overlord_render_mission_cards'
    ? { missionIds: [server.fixtures.cardMission.id] }
    : { projectId: project() };

describe('MCP Apps widgets in the basic-host test host', { skip, concurrency: false }, () => {
  before(async () => {
    const { startFixtureServer } = await import('./fixture-server.ts');
    server = await startFixtureServer();
    browser = await Browser.launch();
  });

  after(async () => {
    await browser?.close();
    await server?.close();
  });

  test('a UI host gets every render tool linked to an MCP App resource with an empty CSP', async () => {
    const m = await mount('overlord_render_queue', { projectId: project() });
    try {
      const tools =
        await m.host<Array<{ name: string; resourceUri: string | null }>>('window.__host.tools');
      for (const [tool, uri] of Object.entries(RENDER_TOOLS)) {
        assert.equal(tools.find(candidate => candidate.name === tool)?.resourceUri, uri, tool);
      }
      // Data tools draw nothing (ADR 0130).
      for (const name of [
        'overlord_search_missions',
        'overlord_load_mission_context',
        'overlord_update_objective'
      ]) {
        assert.equal(
          tools.find(candidate => candidate.name === name)?.resourceUri ?? null,
          null,
          name
        );
      }
      const resources =
        await m.host<Array<{ uri: string; mimeType: string; meta: any }>>(
          'window.__host.resources'
        );
      for (const uri of Object.values(RENDER_TOOLS)) {
        const listed = resources.find(resource => resource.uri === uri);
        assert.ok(listed, `${uri} is listed`);
        assert.equal(listed.mimeType, MIME);
        assert.deepEqual(listed.meta.ui.csp, EMPTY_CSP);
        assert.equal(listed.meta.ui.prefersBorder, true);
      }
      // resources/read: the host checks the MIME type before mounting; content-level metadata.
      const resource = await m.host<{ mimeType: string; csp: unknown; meta: any }>(
        'window.__host.resource'
      );
      assert.equal(resource.mimeType, MIME);
      assert.deepEqual(resource.csp, EMPTY_CSP);
      assert.equal(resource.meta.ui.prefersBorder, true);
    } finally {
      await m.page.close();
    }
  });

  test('a client without the UI extension gets text and structured content only', async () => {
    for (const tool of Object.keys(RENDER_TOOLS) as RenderTool[]) {
      const m = await mount(tool, renderArgs(tool), { ui: false });
      try {
        assert.equal(await m.host('window.__host.phase'), 'text', tool);
        const tools = await m.host<Array<{ resourceUri: string | null }>>('window.__host.tools');
        assert.ok(
          tools.every(candidate => candidate.resourceUri === null),
          `${tool}: no UI links`
        );
        assert.deepEqual(await m.host('window.__host.resources'), [], `${tool}: no UI resources`);
        const result = await m.host<{
          content: Array<{ type: string; text: string }>;
          structuredContent?: unknown;
          _meta?: any;
        }>('window.__host.result');
        assert.ok((result.content[0]?.text ?? '').length > 0, `${tool}: text content`);
        assert.ok(result.structuredContent, `${tool}: structured content`);
        assert.equal(result._meta?.ui, undefined, `${tool}: no UI metadata on the result`);
        const shown = await m.host<string>(`document.getElementById('text-fallback').textContent`);
        assert.ok(shown.length > 0);
        if (tool === 'overlord_render_queue') {
          for (const objective of server.fixtures.queue.objectives) {
            assert.ok(shown.includes(objective.displayId), `the text names ${objective.displayId}`);
          }
        }
        if (tool === 'overlord_render_project_missions') assert.match(shown, /Review mission 6/);
      } finally {
        await m.page.close();
      }
    }
  });

  test('every render result stays under the host size limit, and the widget cannot reach the network', async () => {
    for (const tool of Object.keys(RENDER_TOOLS) as RenderTool[]) {
      const m = await mount(tool, renderArgs(tool));
      try {
        const size = await m.host<number>('JSON.stringify(window.__host.result).length');
        assert.ok(size < RESULT_CHARACTER_LIMIT, `${tool} result is ${size} characters`);
        await m.until(`!document.querySelector('[aria-busy="true"]')`, `${tool} to render`);
        // The resource CSP is empty, so the sandbox's connect-src is 'self' only.
        const fetched = await m.w<string>(String.raw`
          try { await fetch(${JSON.stringify(server.mcpUrl)}, { method: 'POST', body: '{}' }); return 'reached'; }
          catch (error) { return 'blocked'; }
        `);
        assert.equal(fetched, 'blocked', `${tool}: a widget fetch to the MCP server is blocked`);
      } finally {
        await m.page.close();
      }
    }
  });

  test('mission card renders progress, expands to objectives, opens links and reports a refused launch', async () => {
    const { cardMission } = server.fixtures;
    const m = await mount('overlord_render_mission_cards', { missionIds: [cardMission.id] });
    try {
      await m.until(`pageText().includes('Card mission')`, 'the card');
      const text = await m.w<string>('return pageText();');
      assert.match(text, new RegExp(cardMission.displayId.replace(/[.:]/g, '\\$&')));
      assert.equal(await m.w("return Boolean(byText('Full screen'));"), false);
      await m.shot('mission-cards-light-compact');
      // A single card opens expanded; collapse and expand it again.
      assert.equal(
        await m.w(`return all('button[aria-expanded]')[0].getAttribute('aria-expanded');`),
        'true'
      );
      await m.w(`all('button[aria-expanded]')[0].click(); return true;`);
      await m.until(`!pageText().includes('Build the export job')`, 'the card to collapse');
      await m.w(`all('button[aria-expanded]')[0].click(); return true;`);
      await m.until(`pageText().includes('Build the export job')`, 'the objectives');
      for (const label of [
        'Draft the export schema',
        'Build the export job',
        'Document the export'
      ]) {
        assert.ok((await m.w<string>('return pageText();')).includes(label), label);
      }
      await m.shot('mission-cards-light-expanded');

      // Open in Overlord goes through ui/open-link with the web origin.
      await m.w(`byTextStart('Open in Overlord').click(); return true;`);
      const links = await m.page.waitFor(
        `window.__host.events.filter(e => e.type === 'open-link').length > 0`
      );
      assert.ok(links);
      const [link] = await m.events('open-link');
      assert.match(
        link!.params.url,
        /^https:\/\/overlord\.example\.test\/projects\/.+\/missions\//
      );

      // Launching the next objective without a runner is refused, and the card says why.
      const since = Date.now();
      await m.w(`byText('Launch first objective').click(); return true;`);
      await m.until(`byLabel('Confirm launch')`, 'the launch confirmation');
      assert.equal(callsSince(since).length, 0, 'nothing written before confirming');
      await m.shot('mission-cards-launch-confirm');
      await m.w(`byLabel('Confirm launch').querySelector('button').click(); return true;`);
      await m.until(`pageText().includes("Couldn't launch")`, 'the refusal');
      const [launch] = callsSince(since, 'overlord_launch_objective');
      assert.ok(launch, 'the widget wrote through overlord_launch_objective');
      assert.equal((launch.args as Record<string, unknown>).agent, 'claude');
      await m.shot('mission-cards-launch-refused');
    } finally {
      await m.page.close();
    }
  });

  test('project missions stack review (latest five), executing and next, and page review', async () => {
    const m = await mount('overlord_render_project_missions', { projectId: project() });
    try {
      await m.until(`pageText().includes('Executing mission A')`, 'the board');
      await m.shot('project-missions-light');
      const text = await m.w<string>('return pageText();');
      // Review: the latest five of seven (asking the fixture question moved its mission in).
      for (const title of [
        'Question work',
        'Review mission 6',
        'Review mission 3',
        'Executing mission A',
        'Executing mission B',
        'Next mission A',
        'Next mission B'
      ]) {
        assert.ok(text.includes(title), title);
      }
      assert.match(text, /5 of 7/i);
      for (const title of ['Review mission 2', 'Review mission 1']) {
        assert.ok(!text.includes(title), `${title} waits for Show more`);
      }
      assert.ok(
        text.indexOf('Review mission 6') < text.indexOf('Review mission 5'),
        'most recently entered first'
      );
      assert.ok(
        text.indexOf('Review mission 6') < text.indexOf('Executing mission A') &&
          text.indexOf('Executing mission A') < text.indexOf('Next mission A'),
        'review, then executing, then next'
      );
      const since = Date.now();
      await m.w(`byTextStart('Show 2 more').click(); return true;`);
      await m.until(`pageText().includes('Review mission 1')`, 'the rest of review');
      assert.ok((await m.w<string>('return pageText();')).includes('Review mission 2'));
      assert.ok(
        await m.w(`return Boolean(byText('Show the latest 5 only'));`),
        'review collapses again'
      );
      assert.equal(callsSince(since, 'overlord_render_project_missions').length, 1);
    } finally {
      await m.page.close();
    }
  });

  test('human action items: share selection, resolve with confirmation, Undo, and a stale skip', async () => {
    const { humanActions, question } = server.fixtures;
    const m = await mount('overlord_render_human_action_items', { projectId: project() });
    try {
      await m.until(`pageText().includes(${JSON.stringify(question.text)})`, 'the list');
      const text = await m.w<string>('return pageText();');
      for (const action of humanActions) assert.ok(text.includes(action.text), action.text);
      const blocking = humanActions.find(action => action.blocking)!;
      const others = humanActions.filter(action => !action.blocking);
      assert.ok(text.indexOf(blocking.text) < text.indexOf(others[0]!.text), 'blocking first');
      await m.shot('action-items-light');

      // Ticking shares the selection with the model (ui/update-model-context), nothing else.
      const since = Date.now();
      await m.w(
        `byLabel(${JSON.stringify(`Share with chat: ${blocking.text}`)}).click(); return true;`
      );
      await m.page.waitFor(`window.__host.events.some(e => e.type === 'model-context')`, {
        what: 'model context'
      });
      const [context] = (await m.events('model-context')).slice(-1);
      assert.ok(
        JSON.stringify(context!.params).includes(blocking.id),
        'the context names the item id'
      );
      assert.equal(callsSince(since).length, 0, 'selection writes nothing');

      // The message button is the fallback handoff (ui/message).
      await m.w(`byText('Ask agent about these').click(); return true;`);
      await m.page.waitFor(`window.__host.events.some(e => e.type === 'message')`, {
        what: 'the message'
      });
      const [message] = await m.events('message');
      assert.equal(message!.params.role, 'user');
      assert.ok(message!.params.content[0].text.includes(blocking.text));

      // Mark done asks first, then resolves; Undo restores.
      const row = (label: string) =>
        `byLabel(${JSON.stringify(`Share with chat: ${label}`)}).closest('li')`;
      await m.w(
        `${row(others[0]!.text)}.querySelector('button[aria-expanded]').click(); return true;`
      );
      await m.until(`byText('Mark done')`, 'Mark done');
      await m.w(`byText('Mark done').click(); return true;`);
      await m.until(`pageText().includes('Mark this as done?')`, 'the confirmation');
      assert.equal(
        callsSince(since, 'overlord_resolve_items').length,
        0,
        'nothing written before confirming'
      );
      await m.w(
        `all('button').filter(b => b.textContent.trim() === 'Mark done').at(-1).click(); return true;`
      );
      await m.until(`pageText().includes('Marked done by you')`, 'the resolved row');
      assert.equal(callsSince(since, 'overlord_resolve_items').length, 1);
      await m.shot('action-items-resolved');
      await m.w(`byLabel(${JSON.stringify(`Undo: ${others[0]!.text}`)}).click(); return true;`);
      await m.until(`!pageText().includes('Marked done by you')`, 'the Undo');
      assert.equal(callsSince(since, 'overlord_restore_items').length, 1);

      // Stale: someone else resolves the item first; the widget reports the skip, not a failure.
      await server.protocol('resolve-items', {
        '--close-items-json': JSON.stringify([
          { id: others[1]!.id, status: 'done', reason: 'Done elsewhere.' }
        ])
      });
      await m.w(
        `${row(others[1]!.text)}.querySelector('button[aria-expanded]').click(); return true;`
      );
      await m.until(`byText('Mark done')`, 'Mark done');
      await m.w(`byText('Mark done').click(); return true;`);
      await m.until(`pageText().includes('Mark this as done?')`, 'the confirmation');
      await m.w(
        `all('button').filter(b => b.textContent.trim() === 'Mark done').at(-1).click(); return true;`
      );
      await m.until(
        `!pageText().includes('Saving…') && !pageText().includes('Mark this as done?')`,
        'the outcome'
      );
      const after = await m.w<string>('return pageText();');
      assert.ok(
        !after.includes('Marked done by you'),
        'a stale item is not shown as resolved by you'
      );
      await m.shot('action-items-stale');

      // The question: without a live run it cannot be answered here, and the row says so.
      const questionRow = `all('li').find(li => li.textContent.includes(${JSON.stringify(question.text)}))`;
      await m.w(`${questionRow}.querySelector('button[aria-expanded]').click(); return true;`);
      await m.until(`${questionRow}.textContent.includes('CSV')`, 'the options');
    } finally {
      await m.page.close();
    }
  });

  test('objective queue: settings save, a stale write rolls back with the reason, reorder and remove', async () => {
    const { queue } = server.fixtures;
    const [first, second, third] = queue.objectives;
    const m = await mount('overlord_render_queue', { projectId: project() });
    try {
      await m.until(`byLabel(${JSON.stringify(`Agent for ${first!.label}`)})`, 'the menus');
      // Three named menus per row (agent, model, thinking).
      const names = await m.w<string[]>(
        `return all('select').map(s => s.getAttribute('aria-label'));`
      );
      for (const objective of queue.objectives) {
        assert.ok(names.includes(`Agent for ${objective.label}`));
        assert.ok(names.includes(`Model for ${objective.label}`));
        assert.ok(
          names.some(
            name => name.endsWith(` for ${objective.label}`) && !/^(Agent|Model) /.test(name)
          )
        );
      }
      await m.shot('objective-queue-light');

      // A model change sends agent, model and level together with the revision it saw.
      assert.ok(queue.otherModel, 'the fixture has a second model');
      let since = Date.now();
      await m.w(
        `setSelect(byLabel(${JSON.stringify(`Model for ${first!.label}`)}), ${JSON.stringify(queue.otherModel!.id)}); return true;`
      );
      await m.until(`!pageText().includes('Saving…')`, 'the save');
      const [update] = callsSince(since, 'overlord_update_objective');
      assert.ok(update, 'the widget wrote through overlord_update_objective');
      const args = update.args as Record<string, unknown>;
      assert.equal(args.objectiveId, first!.id);
      assert.equal(args.agent, queue.agent);
      assert.equal(args.model, queue.otherModel!.id);
      assert.equal(args.reasoningEffort, queue.level);
      assert.equal(typeof args.expectedRevision, 'number');
      let live = await liveQueue();
      assert.equal(
        live.find(entry => entry.objective.id === first!.id)?.settings.model,
        queue.otherModel!.id
      );
      await m.shot('objective-queue-saved');

      // Stale: the objective's level changes elsewhere; the widget's model write carries the
      // revision it saw, is refused, and the row rolls back to what the server holds.
      assert.ok(queue.otherLevel, 'the fixture model has a second level');
      await server.protocol('update-objective', {
        '--objective-id': second!.id,
        '--objective-agent': queue.agent,
        '--objective-model': queue.model,
        '--objective-reasoning-effort': queue.otherLevel!
      });
      since = Date.now();
      await m.w(
        `setSelect(byLabel(${JSON.stringify(`Model for ${second!.label}`)}), ${JSON.stringify(queue.otherModel!.id)}); return true;`
      );
      await m.until(`byText('Retry')`, 'the refusal with Retry');
      const [stale] = callsSince(since, 'overlord_update_objective');
      assert.ok(stale, 'the widget tried the write');
      const rolledBack = await m.w<{ model: string; level: string; note: string }>(String.raw`
        const model = byLabel(${JSON.stringify(`Model for ${second!.label}`)});
        const row = model.closest('li');
        const level = all('select').filter(s => row.contains(s))[2];
        return { model: model.value, level: level.value, note: row.querySelector('[role="status"]').textContent };
      `);
      assert.equal(rolledBack.model, queue.model, 'the model menu rolls back to the server value');
      assert.equal(rolledBack.level, queue.otherLevel, 'the row shows the level set elsewhere');
      assert.match(
        rolledBack.note,
        /changed|someone|since|newer|refresh/i,
        `the reason is shown: ${rolledBack.note}`
      );
      live = await liveQueue();
      assert.equal(
        live.find(entry => entry.objective.id === second!.id)?.settings.model,
        queue.model
      );
      await m.shot('objective-queue-stale-refused');

      // Reorder: move the first row down.
      since = Date.now();
      await m.w(`byLabel(${JSON.stringify(`Move ${first!.label} down`)}).click(); return true;`);
      await m.page.waitFor('true');
      await m.until(
        `all('li').findIndex(li => li.textContent.includes(${JSON.stringify(first!.label)})) > all('li').findIndex(li => li.textContent.includes(${JSON.stringify(second!.label)}))`,
        'the new order'
      );
      assert.equal(callsSince(since, 'overlord_reorder_run_queue').length, 1);
      live = await liveQueue();
      assert.deepEqual(
        live.map(entry => entry.objective.id),
        [second!.id, first!.id, third!.id]
      );

      // Remove asks first, then dequeues; the objective is kept.
      since = Date.now();
      await m.w(
        `byLabel(${JSON.stringify(`Remove ${third!.label} from the queue`)}).click(); return true;`
      );
      await m.until(`byText('Keep')`, 'the remove confirmation');
      assert.equal(callsSince(since).length, 0, 'nothing written before confirming');
      await m.w(`byText('Remove').click(); return true;`);
      await m.until(`pageText().includes('Removed ')`, 'the removal');
      live = await liveQueue();
      assert.deepEqual(
        live.map(entry => entry.objective.id),
        [second!.id, first!.id]
      );
      await m.shot('objective-queue-removed');
    } finally {
      await m.page.close();
    }
  });

  test('a theme change from the host restyles each widget in place', async () => {
    for (const tool of Object.keys(RENDER_TOOLS) as RenderTool[]) {
      const m = await mount(tool, renderArgs(tool), { theme: 'light' });
      try {
        await m.until(`!document.querySelector('[aria-busy="true"]')`, `${tool} to render`);
        const light = await m.w<{ dark: boolean; bg: string }>(
          `return { dark: document.documentElement.classList.contains('dark'), bg: getComputedStyle(document.body).backgroundColor, color: getComputedStyle(document.body).color };`
        );
        assert.equal(light.dark, false, `${tool} starts light`);
        await m.host(`window.__host.setTheme('dark')`);
        await m.until(
          `document.documentElement.classList.contains('dark')`,
          `${tool} to turn dark`
        );
        const dark = await m.w<{ color: string }>(
          `return { color: getComputedStyle(document.body).color };`
        );
        assert.notEqual(
          dark.color,
          (light as unknown as { color: string }).color,
          `${tool} text colour follows the theme`
        );
        await m.shot(`${tool.replace('overlord_render_', '')}-dark`);
      } finally {
        await m.page.close();
      }
    }
  });

  test('at 390px and at desktop width no widget scrolls sideways', async () => {
    for (const [width, mobile] of [
      [390, true],
      [1280, false]
    ] as const) {
      for (const tool of Object.keys(RENDER_TOOLS) as RenderTool[]) {
        const m = await mount(tool, renderArgs(tool), { width, mobile });
        try {
          await m.until(`!document.querySelector('[aria-busy="true"]')`, `${tool} to render`);
          const overflow = await m.w<{
            scroll: number;
            client: number;
            platform: string | undefined;
          }>(
            `return { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, platform: document.documentElement.dataset.platform };`
          );
          assert.ok(
            overflow.scroll <= overflow.client + 1,
            `${tool} at ${width}px: ${overflow.scroll} > ${overflow.client}`
          );
          assert.equal(overflow.platform, mobile ? 'mobile' : 'web');
          const sizes = (await m.events('size')).map(event => event.params.height).filter(Boolean);
          assert.ok(sizes.length > 0, `${tool} reports its height to the host (autoResize)`);
          await m.shot(`${tool.replace('overlord_render_', '')}-${width}`);
        } finally {
          await m.page.close();
        }
      }
    }
  });

  test('accessibility: names, keyboard reach, visible focus, contrast in both themes, touch targets', async () => {
    const report: Record<string, unknown> = {};
    const problems: string[] = [];
    const check = (ok: boolean, message: string) => {
      if (!ok) problems.push(message);
    };
    for (const tool of Object.keys(RENDER_TOOLS) as RenderTool[]) {
      for (const theme of ['light', 'dark'] as const) {
        const m = await mount(tool, renderArgs(tool), { theme });
        try {
          await m.until(`!document.querySelector('[aria-busy="true"]')`, `${tool} to render`);
          // Expand the first row so detail controls are checked too.
          await m.w(
            `const b = all('button[aria-expanded="false"]')[0]; if (b) b.click(); return true;`
          );
          await new Promise(resolve => setTimeout(resolve, 150));
          const ax = await axControls(m);
          if (theme === 'light') report[`${tool}/accessible-names`] = ax;
          const unnamed = ax.filter(control => control.name === '');
          check(
            unnamed.length === 0,
            `${tool}: controls without an accessible name: ${JSON.stringify(unnamed)}`
          );
          if (tool === 'overlord_render_queue') {
            // The three menus of every row (agent, model, thinking), named for their objective.
            // Earlier tests remove an entry, so count whole rows rather than a fixed number.
            const menus = ax.filter(control => control.role === 'combobox');
            check(
              menus.length >= 3 &&
                menus.filter(menu => menu.name.startsWith('Agent for ')).length * 3 ===
                  menus.length &&
                menus.filter(menu => menu.name.startsWith('Model for ')).length * 3 ===
                  menus.length &&
                menus.every(menu => / for \S/.test(menu.name)),
              `queue: three menus named per objective: ${JSON.stringify(menus)}`
            );
          }
          if (tool === 'overlord_render_human_action_items') {
            const boxes = ax.filter(control => control.role === 'checkbox');
            check(
              boxes.length >= 3 && boxes.every(box => box.name.startsWith('Share with chat: ')),
              `action items: selection checkboxes named per item: ${JSON.stringify(boxes)}`
            );
          }
          const { checked, failures } = await contrast(m, theme);
          report[`${tool}/${theme}/contrast`] = { checked, failures };
          assert.ok(checked > 0);
          check(
            failures.length === 0,
            `${tool} ${theme}: text below 4.5:1: ${JSON.stringify(failures)}`
          );
          if (theme === 'light') {
            const keyboard = await keyboardPass(m);
            report[`${tool}/keyboard`] = keyboard;
            check(
              keyboard.missed.length === 0,
              `${tool}: controls the keyboard cannot reach: ${JSON.stringify(keyboard.missed)}`
            );
            check(
              keyboard.unfocusedIndicator.length === 0,
              `${tool}: controls without a visible focus indicator: ${JSON.stringify(keyboard.unfocusedIndicator)}`
            );
          }
        } finally {
          await m.page.close();
        }
      }
      const mobile = await mount(tool, renderArgs(tool), { width: 390, mobile: true });
      try {
        await mobile.until(`!document.querySelector('[aria-busy="true"]')`, `${tool} to render`);
        const small = await mobile.w<Array<Record<string, unknown>>>(TOUCH_TARGET_PROBE);
        report[`${tool}/touch`] = small;
        check(
          small.length === 0,
          `${tool}: touch targets under 44px at 390px: ${JSON.stringify(small)}`
        );
      } finally {
        await mobile.page.close();
      }
    }
    mkdirSync(screensDir, { recursive: true });
    writeFileSync(
      path.join(screensDir, 'accessibility-report.json'),
      JSON.stringify(report, null, 2)
    );
    assert.deepEqual(problems, []);
  });

  for (const [tool, label] of [
    ['overlord_render_project_missions', 'Executing mission A'],
    ['overlord_render_human_action_items', 'For you'],
    ['overlord_render_queue', 'Run Queue']
  ] as const) {
    test(`${tool} offers Full screen only when the host advertises it`, async () => {
      for (const fullscreen of [true, false]) {
        const m = await mount(tool, renderArgs(tool), { fullscreen });
        try {
          await m.until(`pageText().includes(${JSON.stringify(label)})`, 'the list');
          assert.equal(await m.w("return Boolean(byText('Full screen'));"), fullscreen);
          if (!fullscreen) {
            assert.deepEqual(await m.events('display-mode'), []);
            continue;
          }

          await m.w("byText('Full screen').click();");
          await m.until(
            "document.documentElement.dataset.displayMode === 'fullscreen' && byText('Exit full screen')?.disabled === false",
            'the fullscreen view'
          );
          assert.equal(await m.host('document.body.dataset.displayMode'), 'fullscreen');

          await m.w("byText('Exit full screen').click();");
          await m.until(
            "document.documentElement.dataset.displayMode === 'inline' && byText('Full screen')",
            'the inline view'
          );
          assert.deepEqual(
            (await m.events('display-mode')).map(event => event.params),
            [
              { requested: 'fullscreen', granted: 'fullscreen' },
              { requested: 'inline', granted: 'inline' }
            ]
          );
        } finally {
          await m.page.close();
        }
      }
    });
  }
});
