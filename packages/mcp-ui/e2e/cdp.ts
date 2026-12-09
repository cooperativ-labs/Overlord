/**
 * A small Chrome DevTools Protocol driver for the MCP Apps browser suite, on Node built-ins
 * only (`WebSocket`, `child_process`): it launches the Chrome or Chromium already on the
 * machine (`CHROME_PATH`, or the usual install locations), opens pages, evaluates script in
 * any frame, including the widget frame two levels down (host page → sandbox proxy →
 * widget), and sends real key presses.
 *
 * The host and its sandbox listen on the same site (127.0.0.1, two ports), so all three
 * frames share a renderer and their execution contexts are visible on one page session.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
};
type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void;

export function findChrome(): string | null {
  const fromEnv = process.env.CHROME_PATH?.trim();
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium'
        ]
      : process.platform === 'win32'
        ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe']
        : [];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  if (process.platform !== 'win32') {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      try {
        const found = execFileSync('which', [name], { encoding: 'utf8' }).trim();
        if (found) return found;
      } catch {
        // not installed under this name
      }
    }
  }
  return null;
}

class Connection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message: string };
        sessionId?: string;
      };
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result);
        return;
      }
      if (message.method) {
        for (const listener of this.listeners.get(message.method) ?? []) {
          listener(message.params ?? {}, message.sessionId);
        }
      }
    });
    socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('Browser closed'));
      this.pending.clear();
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: object = {},
    sessionId?: string
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, method });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(method: string, listener: Listener): () => void {
    const set = this.listeners.get(method) ?? new Set();
    set.add(listener);
    this.listeners.set(method, set);
    return () => set.delete(listener);
  }

  close(): void {
    this.socket.close();
  }
}

export type FrameInfo = { id: string; url: string; depth: number; parentId: string | null };

export class Page {
  /** Default execution context per frame id. */
  private readonly contexts = new Map<string, number>();
  private readonly unsubscribe: Array<() => void> = [];
  readonly consoleMessages: string[] = [];

  constructor(
    private readonly connection: Connection,
    readonly sessionId: string,
    readonly targetId: string
  ) {
    this.unsubscribe.push(
      connection.on('Runtime.executionContextCreated', (params, session) => {
        if (session !== sessionId) return;
        const context = params.context as {
          id: number;
          auxData?: { frameId?: string; isDefault?: boolean };
        };
        if (context.auxData?.isDefault && context.auxData.frameId) {
          this.contexts.set(context.auxData.frameId, context.id);
        }
      }),
      connection.on('Runtime.executionContextDestroyed', (params, session) => {
        if (session !== sessionId) return;
        for (const [frameId, contextId] of this.contexts) {
          if (contextId === params.executionContextId) this.contexts.delete(frameId);
        }
      }),
      connection.on('Runtime.executionContextsCleared', (_params, session) => {
        if (session === sessionId) this.contexts.clear();
      }),
      connection.on('Runtime.consoleAPICalled', (params, session) => {
        if (session !== sessionId) return;
        const args = (params.args as Array<{ value?: unknown; description?: string }>) ?? [];
        this.consoleMessages.push(
          `${String(params.type)}: ${args.map(arg => (arg.value !== undefined ? String(arg.value) : (arg.description ?? ''))).join(' ')}`
        );
      }),
      connection.on('Runtime.exceptionThrown', (params, session) => {
        if (session !== sessionId) return;
        const details = params.exceptionDetails as {
          text?: string;
          exception?: { description?: string };
        };
        this.consoleMessages.push(
          `exception: ${details.exception?.description ?? details.text ?? ''}`
        );
      })
    );
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}): Promise<T> {
    return this.connection.send<T>(method, params, this.sessionId);
  }

  async goto(url: string): Promise<void> {
    const loaded = new Promise<void>(resolve => {
      const off = this.connection.on('Page.loadEventFired', (_params, session) => {
        if (session !== this.sessionId) return;
        off();
        resolve();
      });
    });
    const result = await this.send<{ errorText?: string }>('Page.navigate', { url });
    if (result.errorText) throw new Error(`Navigation failed: ${result.errorText}`);
    await loaded;
  }

  /** Sets the viewport: `mobile` also turns on touch, so `(pointer: coarse)` matches. */
  async setViewport(width: number, height: number, { mobile = false } = {}): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 3 : 1,
      mobile
    });
    await this.send(
      'Emulation.setTouchEmulationEnabled',
      mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }
    );
  }

  async frames(): Promise<FrameInfo[]> {
    type Tree = { frame: { id: string; url: string; parentId?: string }; childFrames?: Tree[] };
    const { frameTree } = await this.send<{ frameTree: Tree }>('Page.getFrameTree');
    const out: FrameInfo[] = [];
    const walk = (tree: Tree, depth: number) => {
      out.push({
        id: tree.frame.id,
        url: tree.frame.url,
        depth,
        parentId: tree.frame.parentId ?? null
      });
      for (const child of tree.childFrames ?? []) walk(child, depth + 1);
    };
    walk(frameTree, 0);
    return out;
  }

  /** Evaluates `expression` (awaited, returned by value) in the page or in one frame. */
  async evaluate<T = unknown>(expression: string, frameId?: string): Promise<T> {
    let contextId: number | undefined;
    if (frameId) {
      contextId = this.contexts.get(frameId);
      if (contextId === undefined) throw new Error(`No execution context for frame ${frameId}`);
    }
    const result = await this.send<{
      result: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      ...(contextId !== undefined ? { contextId } : {})
    });
    if (result.exceptionDetails) {
      throw new Error(
        `Evaluation failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`
      );
    }
    return result.result.value as T;
  }

  /** Polls `expression` in a frame until it returns a truthy value. */
  async waitFor<T = unknown>(
    expression: string,
    {
      frameId,
      timeoutMs = 15_000,
      what
    }: { frameId?: () => Promise<string>; timeoutMs?: number; what?: string } = {}
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown = null;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate<T>(expression, frameId ? await frameId() : undefined);
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(
      `Timed out waiting for ${what ?? expression}${lastError ? ` (last error: ${String(lastError)})` : ''}`
    );
  }

  /** A real key press, delivered to whatever has focus. */
  async press(
    key: 'Tab' | 'Enter' | ' ' | 'Escape' | 'ArrowDown',
    { shift = false } = {}
  ): Promise<void> {
    const codes: Record<string, { code: string; keyCode: number; text?: string }> = {
      Tab: { code: 'Tab', keyCode: 9 },
      Enter: { code: 'Enter', keyCode: 13, text: '\r' },
      ' ': { code: 'Space', keyCode: 32, text: ' ' },
      Escape: { code: 'Escape', keyCode: 27 },
      ArrowDown: { code: 'ArrowDown', keyCode: 40 }
    };
    const { code, keyCode, text } = codes[key]!;
    const modifiers = shift ? 8 : 0;
    await this.send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      modifiers,
      ...(text ? { text } : {})
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      modifiers
    });
  }

  async screenshot(): Promise<Buffer> {
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true
    });
    return Buffer.from(data, 'base64');
  }

  async close(): Promise<void> {
    for (const off of this.unsubscribe) off();
    await this.connection
      .send('Target.closeTarget', { targetId: this.targetId })
      .catch(() => undefined);
  }
}

export class Browser {
  private constructor(
    private readonly process: ChildProcess,
    private readonly connection: Connection,
    private readonly profileDir: string
  ) {}

  static async launch(): Promise<Browser> {
    const executable = findChrome();
    if (!executable) throw new Error('No Chrome or Chromium found; set CHROME_PATH');
    const profileDir = mkdtempSync(
      path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'mcp-apps-chrome-')
    );
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-features=Translate,OptimizationHints,MediaRouter',
      '--hide-scrollbars',
      '--mute-audio',
      '--window-size=1280,900',
      // CI runners (Ubuntu 23.10+) restrict the user namespaces Chrome's sandbox needs.
      ...(process.env.CI ? ['--no-sandbox'] : []),
      'about:blank'
    ];
    const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const endpoint = await new Promise<string>((resolve, reject) => {
      let buffered = '';
      const timer = setTimeout(
        () => reject(new Error(`Chrome did not start: ${buffered}`)),
        20_000
      );
      child.stderr!.on('data', chunk => {
        buffered += String(chunk);
        const match = buffered.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited (${code}): ${buffered}`));
      });
    });
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome')), {
        once: true
      });
    });
    return new Browser(child, new Connection(socket), profileDir);
  }

  async newPage(): Promise<Page> {
    const { targetId } = await this.connection.send<{ targetId: string }>('Target.createTarget', {
      url: 'about:blank'
    });
    const { sessionId } = await this.connection.send<{ sessionId: string }>(
      'Target.attachToTarget',
      {
        targetId,
        flatten: true
      }
    );
    const page = new Page(this.connection, sessionId, targetId);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    return page;
  }

  async close(): Promise<void> {
    await this.connection.send('Browser.close').catch(() => undefined);
    this.connection.close();
    await new Promise<void>(resolve => {
      if (this.process.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        this.process.kill('SIGKILL');
        resolve();
      }, 5000);
      this.process.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rmSync(this.profileDir, { recursive: true, force: true });
  }
}
