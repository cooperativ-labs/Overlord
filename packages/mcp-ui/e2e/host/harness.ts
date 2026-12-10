/**
 * Test host for the Overlord MCP Apps widgets.
 *
 * Adapted from the ext-apps basic-host example
 * (github.com/modelcontextprotocol/ext-apps, examples/basic-host, src/implementation.ts,
 * MIT / Apache-2.0): the same `AppBridge` wiring, the same host capabilities and host
 * context, the same double-iframe sandbox on a second origin, and the same CSP header on the
 * sandbox page. What differs: there is no tool picker UI (the page reads one tool call from
 * its query string), the client may declare the MCP Apps UI extension at `initialize`
 * (`?ui=1`, which hosts that render widgets are expected to send; the upstream example sends
 * no capabilities), and every bridge event is recorded on `window.__host` for the browser
 * suite (`e2e/widgets.e2e.test.ts`) to read.
 *
 * Query: `server` (MCP URL), `sandbox` (sandbox page URL), `tool`, `args` (JSON), `ui`
 * (`1` to declare the UI extension), `theme` (`light` | `dark`), `platform`
 * (`web` | `mobile`), `message` (`accept` | `decline`: how `ui/message` is answered).
 */
import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport
} from '@modelcontextprotocol/client';
import {
  AppBridge,
  getToolUiResourceUri,
  type McpUiHostContext,
  type McpUiResourceCsp,
  PostMessageTransport,
  RESOURCE_MIME_TYPE
} from '@modelcontextprotocol/ext-apps/app-bridge';

import { HOST_STYLE_VARIABLES } from './host-styles.ts';

type HostEvent = { at: number; type: string; params: unknown };

type HostState = {
  phase: 'connecting' | 'calling' | 'mounting' | 'mounted' | 'text' | 'failed';
  error: string | null;
  serverName: string | null;
  tools: Array<{ name: string; resourceUri: string | null }>;
  resources: Array<{ uri: string; mimeType: string | undefined; meta: unknown }>;
  resource: {
    mimeType: string | undefined;
    csp: McpUiResourceCsp | undefined;
    meta: unknown;
  } | null;
  result: CallToolResult | null;
  events: HostEvent[];
  setTheme: (theme: 'light' | 'dark') => void;
  setContainer: (width: number) => void;
};

const params = new URLSearchParams(location.search);
const IMPLEMENTATION = { name: 'Overlord MCP Apps test host', version: '1.0.0' };
const UI_EXTENSION = 'io.modelcontextprotocol/ui';

let theme: 'light' | 'dark' = params.get('theme') === 'dark' ? 'dark' : 'light';
let bridge: AppBridge | null = null;

const state: HostState = {
  phase: 'connecting',
  error: null,
  serverName: null,
  tools: [],
  resources: [],
  resource: null,
  result: null,
  events: [],
  setTheme(next) {
    theme = next;
    applyTheme();
    record('host-context', { theme: next });
    void bridge?.sendHostContextChange({ theme: next });
  },
  setContainer(width) {
    void bridge?.sendHostContextChange({ containerDimensions: { width, maxHeight: 6000 } });
  }
};
(window as unknown as { __host: HostState }).__host = state;

function record(type: string, payload: unknown): void {
  state.events.push({ at: Date.now(), type, params: payload });
}

function applyTheme(): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}
applyTheme();

function fail(error: unknown): void {
  state.phase = 'failed';
  state.error = error instanceof Error ? error.message : String(error);
  record('failed', state.error);
}

async function connect(serverUrl: URL): Promise<Client> {
  const declareUi = params.get('ui') === '1';
  const client = new Client(IMPLEMENTATION, {
    capabilities: declareUi
      ? { extensions: { [UI_EXTENSION]: { mimeTypes: [RESOURCE_MIME_TYPE] } } }
      : {}
  });
  await client.connect(new StreamableHTTPClientTransport(serverUrl));
  return client;
}

/** Loads the outer sandbox proxy on its own origin, as basic-host's `loadSandboxProxy`. */
function loadSandboxProxy(iframe: HTMLIFrameElement, csp: McpUiResourceCsp | undefined) {
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  const ready = new Promise<void>(resolve => {
    const listener = ({ source, data }: MessageEvent) => {
      if (
        source === iframe.contentWindow &&
        data?.method === 'ui/notifications/sandbox-proxy-ready'
      ) {
        window.removeEventListener('message', listener);
        resolve();
      }
    };
    window.addEventListener('message', listener);
  });
  const url = new URL(params.get('sandbox') ?? '');
  if (csp) url.searchParams.set('csp', JSON.stringify(csp));
  iframe.src = url.href;
  return ready;
}

function newBridge(client: Client, iframe: HTMLIFrameElement): AppBridge {
  const capabilities = client.getServerCapabilities();
  const platform = params.get('platform') === 'mobile' ? 'mobile' : 'web';
  const hostContext: McpUiHostContext = {
    theme,
    platform,
    styles: { variables: HOST_STYLE_VARIABLES },
    containerDimensions: { maxHeight: 6000, width: iframe.clientWidth || undefined },
    displayMode: 'inline',
    availableDisplayModes: params.get('fullscreen') === '0' ? ['inline'] : ['inline', 'fullscreen'],
    locale: 'en-US',
    timeZone: 'UTC'
  };
  const appBridge = new AppBridge(
    client,
    IMPLEMENTATION,
    {
      openLinks: {},
      serverTools: capabilities?.tools,
      serverResources: capabilities?.resources,
      message: { text: {} },
      updateModelContext: { text: {} }
    },
    { hostContext }
  );

  const observer = new ResizeObserver(([entry]) => {
    const width = Math.round(entry?.contentRect.width ?? 0);
    if (width > 0)
      void appBridge.sendHostContextChange({ containerDimensions: { width, maxHeight: 6000 } });
  });
  observer.observe(iframe);

  appBridge.onmessage = async messageParams => {
    record('message', messageParams);
    return params.get('message') === 'decline' ? { isError: true } : {};
  };
  appBridge.onopenlink = async linkParams => {
    // Recorded, not opened: a test must not navigate away.
    record('open-link', linkParams);
    return {};
  };
  appBridge.onloggingmessage = logParams => record('log', logParams);
  appBridge.onupdatemodelcontext = async contextParams => {
    record('model-context', contextParams);
    return {};
  };
  appBridge.onsizechange = async ({ width, height }) => {
    record('size', { width, height });
    if (height !== undefined) iframe.style.height = `${height}px`;
    if (width !== undefined) iframe.style.minWidth = `min(${width}px, 100%)`;
  };
  appBridge.onrequestdisplaymode = async request => {
    const mode = request.mode === 'fullscreen' ? 'fullscreen' : 'inline';
    record('display-mode', { requested: request.mode, granted: mode });
    document.body.dataset.displayMode = mode;
    void appBridge.sendHostContextChange({ displayMode: mode });
    return { mode };
  };
  return appBridge;
}

async function main(): Promise<void> {
  const client = await connect(new URL(params.get('server') ?? '', location.href));
  state.serverName = client.getServerVersion()?.name ?? null;
  const tools = (await client.listTools()).tools;
  state.tools = tools.map(tool => ({
    name: tool.name,
    resourceUri: getToolUiResourceUri(tool) ?? null
  }));
  const resources = (await client.listResources()).resources;
  state.resources = resources.map(resource => ({
    uri: resource.uri,
    mimeType: resource.mimeType,
    meta: (resource as { _meta?: unknown })._meta ?? null
  }));

  const name = params.get('tool') ?? '';
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const input = JSON.parse(params.get('args') ?? '{}') as Record<string, unknown>;

  state.phase = 'calling';
  const resultPromise = client.callTool({ name, arguments: input }) as Promise<CallToolResult>;
  const uri = getToolUiResourceUri(tool);
  if (!uri) {
    // No UI link: show what a text-only host shows, the text content.
    const result = await resultPromise;
    state.result = result;
    const pre = document.getElementById('text-fallback')!;
    pre.textContent = result.content
      .map(block => (block.type === 'text' ? block.text : `[${block.type}]`))
      .join('\n');
    state.phase = 'text';
    return;
  }

  const read = await client.readResource({ uri });
  if (read.contents.length !== 1)
    throw new Error(`Unexpected contents count: ${read.contents.length}`);
  const content = read.contents[0]!;
  if (content.mimeType !== RESOURCE_MIME_TYPE)
    throw new Error(`Unsupported MIME type: ${content.mimeType}`);
  const html = 'blob' in content ? atob(content.blob) : content.text;
  const contentMeta = (content as { _meta?: { ui?: { csp?: McpUiResourceCsp } } })._meta;
  const listed = resources.find(resource => resource.uri === uri) as
    | { _meta?: { ui?: { csp?: McpUiResourceCsp } } }
    | undefined;
  const csp = contentMeta?.ui?.csp ?? listed?._meta?.ui?.csp;
  state.resource = { mimeType: content.mimeType, csp, meta: contentMeta ?? null };

  state.phase = 'mounting';
  const iframe = document.getElementById('app') as HTMLIFrameElement;
  await loadSandboxProxy(iframe, csp);
  bridge = newBridge(client, iframe);
  const initialized = new Promise<void>(resolve => {
    bridge!.oninitialized = () => resolve();
  });
  await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
  await bridge.sendSandboxResourceReady({ html, csp });
  await initialized;
  record('initialized', null);
  void bridge.sendToolInput({ arguments: input });
  resultPromise.then(
    result => {
      state.result = result;
      record('tool-result', { isError: result.isError === true });
      void bridge!.sendToolResult(result);
      state.phase = 'mounted';
    },
    error => {
      record('tool-cancelled', String(error));
      void bridge!.sendToolCancelled({
        reason: error instanceof Error ? error.message : String(error)
      });
      state.phase = 'mounted';
    }
  );
}

main().catch(fail);
