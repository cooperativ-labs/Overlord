import type { CallToolResult } from '@modelcontextprotocol/client';
import {
  App,
  applyHostFonts,
  type McpUiDisplayMode,
  type McpUiHostCapabilities,
  type McpUiHostContext,
  PostMessageTransport
} from '@modelcontextprotocol/ext-apps';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState
} from 'react';

import { errorFromThrown, type ToolOutcome, toolOutcome, type WidgetError } from './result.ts';
import { applyWidgetEnvironment, type WidgetEnvironment, widgetEnvironment } from './theme.ts';

/**
 * The host bridge every Overlord widget runs inside. It is the portable MCP Apps
 * standard only (spec 2026-01-26) through the `App` class of
 * `@modelcontextprotocol/ext-apps`: no host-specific globals, and no network access of
 * its own. Server data reaches a widget only as the tool result the host forwards, or
 * through `tools/call` that the host proxies to Overlord's own MCP server.
 */

export type BridgeStatus = 'connecting' | 'connected' | 'failed';

type BridgeState = {
  status: BridgeStatus;
  app: App | null;
  connectError: WidgetError | null;
  hostContext: McpUiHostContext | undefined;
  hostCapabilities: McpUiHostCapabilities | undefined;
  toolInput: Record<string, unknown> | undefined;
  toolResult: CallToolResult | undefined;
  toolCancelled: boolean;
};

const INITIAL_STATE: BridgeState = {
  status: 'connecting',
  app: null,
  connectError: null,
  hostContext: undefined,
  hostCapabilities: undefined,
  toolInput: undefined,
  toolResult: undefined,
  toolCancelled: false
};

const BridgeContext = createContext<BridgeState>(INITIAL_STATE);

export const OVERLORD_APP_INFO = { name: 'Overlord', version: '1.0.0' } as const;

/** Applies the theme, fonts and safe areas from a host context to the document. */
function applyContext(context: McpUiHostContext | undefined): void {
  if (typeof document === 'undefined') return;
  applyWidgetEnvironment(document.documentElement, widgetEnvironment(context));
  const fonts = context?.styles?.css?.fonts;
  if (typeof fonts === 'string' && fonts.trim() !== '') applyHostFonts(fonts);
}

/**
 * Connects to the host once, before any child renders data. Handlers are registered
 * before `connect`, so the first tool input and result are never missed. A host
 * context change (theme switch, resize, rotation) is merged into the stored context
 * and reapplied while the widget stays open.
 */
export function HostBridgeProvider({
  children,
  appInfo = OVERLORD_APP_INFO
}: {
  children: ReactNode;
  appInfo?: { name: string; version: string };
}) {
  const [state, setState] = useState<BridgeState>(INITIAL_STATE);

  useEffect(() => {
    applyContext(undefined);
    const app = new App(
      { name: appInfo.name, version: appInfo.version },
      { availableDisplayModes: ['inline', 'fullscreen'] },
      { autoResize: true }
    );
    let disposed = false;
    const update = (patch: Partial<BridgeState>) => {
      if (!disposed) setState(previous => ({ ...previous, ...patch }));
    };

    app.ontoolinput = params => {
      update({ toolInput: params.arguments ?? {} });
    };
    app.ontoolresult = params => {
      update({ toolResult: params as CallToolResult, toolCancelled: false });
    };
    app.ontoolcancelled = () => {
      update({ toolCancelled: true });
    };
    app.onhostcontextchanged = params => {
      if (disposed) return;
      setState(previous => {
        const hostContext = { ...previous.hostContext, ...params } as McpUiHostContext;
        applyContext(hostContext);
        return { ...previous, hostContext };
      });
    };
    app.onteardown = async () => ({});

    app
      .connect(new PostMessageTransport(window.parent, window.parent))
      .then(() => {
        const hostContext = app.getHostContext();
        applyContext(hostContext);
        update({
          status: 'connected',
          app,
          hostContext,
          hostCapabilities: app.getHostCapabilities()
        });
      })
      .catch((error: unknown) => {
        update({ status: 'failed', connectError: errorFromThrown(error) });
      });

    return () => {
      disposed = true;
      void app.close().catch(() => undefined);
    };
  }, [appInfo.name, appInfo.version]);

  return <BridgeContext.Provider value={state}>{children}</BridgeContext.Provider>;
}

/** The raw bridge state, for widgets that need something the hooks below do not cover. */
export function useHostBridge(): BridgeState {
  return useContext(BridgeContext);
}

export type ToolResultState<T> =
  | { status: 'waiting' }
  | { status: 'cancelled' }
  | { status: 'bridge_failed'; error: WidgetError }
  | { status: 'error'; error: WidgetError }
  | { status: 'ready'; structuredContent: T | null; text: string };

/**
 * The tool result that mounted this widget. `waiting` until the host forwards it (the
 * widget shows its loading skeleton meanwhile).
 */
export function useToolResult<T = Record<string, unknown>>(): ToolResultState<T> {
  const { status, connectError, toolResult, toolCancelled } = useHostBridge();
  return useMemo<ToolResultState<T>>(() => {
    if (status === 'failed' && connectError)
      return { status: 'bridge_failed', error: connectError };
    if (toolCancelled) return { status: 'cancelled' };
    if (!toolResult) return { status: 'waiting' };
    const outcome = toolOutcome<T>(toolResult);
    return outcome.ok
      ? { status: 'ready', structuredContent: outcome.structuredContent, text: outcome.text }
      : { status: 'error', error: outcome.error };
  }, [status, connectError, toolResult, toolCancelled]);
}

/** The arguments of the tool call that mounted this widget, once the host sends them. */
export function useToolInput(): Record<string, unknown> | undefined {
  return useHostBridge().toolInput;
}

export type HostContextView = WidgetEnvironment & {
  containerDimensions: McpUiHostContext['containerDimensions'];
  availableDisplayModes: McpUiDisplayMode[];
  locale: string | undefined;
  timeZone: string | undefined;
};

/** Theme, container size, safe areas, platform and display mode from the host. */
export function useHostContext(): HostContextView {
  const { hostContext } = useHostBridge();
  return useMemo(() => {
    const env = widgetEnvironment(hostContext);
    return {
      ...env,
      containerDimensions: hostContext?.containerDimensions,
      availableDisplayModes: Array.isArray(hostContext?.availableDisplayModes)
        ? hostContext.availableDisplayModes
        : [],
      locale: typeof hostContext?.locale === 'string' ? hostContext.locale : undefined,
      timeZone: typeof hostContext?.timeZone === 'string' ? hostContext.timeZone : undefined
    };
  }, [hostContext]);
}

/** A host feature that may be missing; `supported` is false until the host declares it. */
export type HostFeature<F> = { supported: boolean } & F;

/**
 * Calls a tool on Overlord's own MCP server through the host (`tools/call`). Supported
 * only when the host declares `serverTools`; a widget without it degrades to read-only.
 */
export function useCallServerTool(): HostFeature<{
  call: <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>
  ) => Promise<ToolOutcome<T>>;
}> {
  const { app, hostCapabilities } = useHostBridge();
  const supported = app !== null && hostCapabilities?.serverTools !== undefined;
  const call = useCallback(
    async <T,>(name: string, args: Record<string, unknown>): Promise<ToolOutcome<T>> => {
      if (!app || !supported) {
        return {
          ok: false,
          error: {
            kind: 'forbidden',
            message: 'This app cannot call Overlord from the widget.',
            code: 'server_tools_unsupported',
            details: null
          }
        };
      }
      try {
        return toolOutcome<T>(await app.callServerTool({ name, arguments: args }));
      } catch (error) {
        return { ok: false, error: errorFromThrown(error) };
      }
    },
    [app, supported]
  );
  return { supported, call };
}

/** Result of a fire-and-report host request: `ok` false when the host refused or failed. */
export type HostRequestResult = { ok: true } | { ok: false; error: WidgetError };

async function hostRequest(run: () => Promise<object>): Promise<HostRequestResult> {
  try {
    const result = (await run()) as { isError?: unknown };
    return result.isError === true
      ? {
          ok: false,
          error: {
            kind: 'failed',
            message: 'The app declined the request.',
            code: null,
            details: null
          }
        }
      : { ok: true };
  } catch (error) {
    return { ok: false, error: errorFromThrown(error) };
  }
}

const UNSUPPORTED: HostRequestResult = {
  ok: false,
  error: {
    kind: 'failed',
    message: 'This app does not support that.',
    code: 'unsupported',
    details: null
  }
};

/**
 * Shares state with the model for its next turn (`ui/update-model-context`). Each call
 * replaces the previous context. Host handling varies; pair it with a message button.
 */
export function useUpdateModelContext(): HostFeature<{
  update: (params: {
    text?: string;
    structuredContent?: Record<string, unknown>;
  }) => Promise<HostRequestResult>;
}> {
  const { app, hostCapabilities } = useHostBridge();
  const supported = app !== null && hostCapabilities?.updateModelContext !== undefined;
  const update = useCallback(
    async (params: { text?: string; structuredContent?: Record<string, unknown> }) => {
      if (!app || !supported) return UNSUPPORTED;
      return hostRequest(() =>
        app.updateModelContext({
          ...(params.text !== undefined ? { content: [{ type: 'text', text: params.text }] } : {}),
          ...(params.structuredContent !== undefined
            ? { structuredContent: params.structuredContent }
            : {})
        })
      );
    },
    [app, supported]
  );
  return { supported, update };
}

/** The longest `ui/message` text a widget sends; Claude accepts up to 8,000 characters. */
export const MAX_MESSAGE_CHARACTERS = 8000;

/**
 * Posts a user message to the chat (`ui/message`). Call it only from a tap: hosts may
 * ask the person first. Text over {@link MAX_MESSAGE_CHARACTERS} is refused, not cut.
 */
export function useSendMessage(): HostFeature<{
  send: (text: string) => Promise<HostRequestResult>;
}> {
  const { app, hostCapabilities } = useHostBridge();
  const supported = app !== null && hostCapabilities?.message !== undefined;
  const send = useCallback(
    async (text: string) => {
      if (!app || !supported) return UNSUPPORTED;
      if (text.length > MAX_MESSAGE_CHARACTERS) {
        return {
          ok: false as const,
          error: {
            kind: 'failed' as const,
            message: `The message is longer than ${MAX_MESSAGE_CHARACTERS} characters.`,
            code: 'message_too_long',
            details: { length: text.length }
          }
        };
      }
      return hostRequest(() =>
        app.sendMessage({ role: 'user', content: [{ type: 'text', text }] })
      );
    },
    [app, supported]
  );
  return { supported, send };
}

/** Opens a link through the host (`ui/open-link`); the frame itself cannot navigate. */
export function useOpenLink(): HostFeature<{ open: (url: string) => Promise<HostRequestResult> }> {
  const { app, hostCapabilities } = useHostBridge();
  const supported = app !== null && hostCapabilities?.openLinks !== undefined;
  const open = useCallback(
    async (url: string) => {
      if (!app || !supported) return UNSUPPORTED;
      return hostRequest(() => app.openLink({ url }));
    },
    [app, supported]
  );
  return { supported, open };
}

/**
 * Asks the host for another display mode (`ui/request-display-mode`). Only `inline` and
 * `fullscreen` are used; a mode is offered only when the host lists it.
 */
export function useRequestDisplayMode(): {
  isAvailable: (mode: 'inline' | 'fullscreen') => boolean;
  current: 'inline' | 'fullscreen' | 'pip';
  request: (mode: 'inline' | 'fullscreen') => Promise<HostRequestResult>;
} {
  const { app, hostContext } = useHostBridge();
  const offered = hostContext?.availableDisplayModes;
  const modes = useMemo(() => (Array.isArray(offered) ? offered : []), [offered]);
  const current = widgetEnvironment(hostContext).displayMode;
  const isAvailable = useCallback(
    (mode: 'inline' | 'fullscreen') => app !== null && modes.includes(mode),
    [app, modes]
  );
  const request = useCallback(
    async (mode: 'inline' | 'fullscreen'): Promise<HostRequestResult> => {
      if (!app || !modes.includes(mode)) return UNSUPPORTED;
      try {
        const result = await app.requestDisplayMode({ mode });
        return result.mode === mode
          ? { ok: true }
          : {
              ok: false,
              error: {
                kind: 'failed',
                message: 'The app kept the current view.',
                code: null,
                details: null
              }
            };
      } catch (error) {
        return { ok: false, error: errorFromThrown(error) };
      }
    },
    [app, modes]
  );
  return { isAvailable, current, request };
}
