import { BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron';
import path from 'node:path';

import {
  addRemoteBackend,
  type BackendRuntimeController,
  clearSessionTokenForProfile,
  getPublicActiveBackend,
  listPublicBackends,
  readSessionTokenForProfile,
  removeRemoteBackend,
  switchActiveBackend,
  writeSessionTokenForProfile
} from './backend-runtime.js';
import {
  clearLocalOpenRouterKey,
  getLocalOpenRouterKey,
  setLocalOpenRouterKey
} from './backend-token-store.js';
import { syncSessionTokenToCliAuth } from './cli-auth-sync.js';
import type { CliUpdater } from './cli-updater.js';
import { openCodexConversation } from './conversation-opener.js';
import { desktopCliResolver } from './desktop-cli.js';
import { readDesktopDeviceIdentity } from './device-identity.js';
import { createDesktopDiagnostics, performanceTracePath } from './diagnostics.js';
import { invokeDesktopLocalTarget } from './local-target-bridge.js';
import { isNativeThemeSource, setNativeThemeSource } from './native-theme.js';
import {
  DEFAULT_QUICK_TASK_HOTKEY,
  getStoredQuickTaskHotkey,
  hideQuickTaskWindow,
  registerQuickTaskHotkey,
  setQuickTaskWindowBounds,
  setQuickTaskWindowSize
} from './quick-task-window.js';
import { type RunnerServiceAction, runRunnerServiceControl } from './runner-service-control.js';
import type { DesktopUpdater } from './updater.js';

/** The backend a CLI command should target, or null to leave it to the CLI's own config. */
function activeBackendUrl(shellOrigin: string): string | null {
  try {
    return getPublicActiveBackend({ shellOrigin }).backendUrl;
  } catch {
    return null;
  }
}

/**
 * The minimal, audited IPC surface exposed to the renderer through the
 * `window.overlord` preload bridge. Each handler is a genuinely shell-only
 * capability (file picking, local metadata writes, opening things in the OS) —
 * no DB access. The SPA feature-detects these; it never requires them.
 */
export function registerIpc({
  getWindow,
  updater,
  cliUpdater,
  preloadPath,
  getShellOrigin,
  getBackendController
}: {
  getWindow: () => BrowserWindow | null;
  updater: DesktopUpdater;
  cliUpdater: CliUpdater;
  preloadPath: string;
  getShellOrigin: () => string;
  getBackendController: () => BackendRuntimeController | null;
}): void {
  const diagnostics = createDesktopDiagnostics(
    () => getPublicActiveBackend({ shellOrigin: getShellOrigin() }).mode
  );
  const isShellSender = (event: Electron.IpcMainInvokeEvent) => {
    const contents = getWindow()?.webContents;
    const frame = event.senderFrame;
    return Boolean(
      contents &&
      frame &&
      event.sender === contents &&
      frame === contents.mainFrame &&
      URL.parse(frame.url)?.origin === getShellOrigin()
    );
  };
  // Restrict profiling/file reveal to our main document, never child frames or popups.
  const requireShell = (event: Electron.IpcMainInvokeEvent) => {
    if (!isShellSender(event)) {
      throw new Error('Diagnostics are available only in the main Overlord window.');
    }
  };
  ipcMain.handle('overlord:diagnostics:status', event => {
    requireShell(event);
    return diagnostics.getStatus();
  });
  ipcMain.handle('overlord:diagnostics:record', event => {
    requireShell(event);
    return diagnostics.record();
  });
  ipcMain.handle('overlord:diagnostics:reveal', event => {
    requireShell(event);
    if (diagnostics.getStatus().state !== 'ready') return false;
    shell.showItemInFolder(performanceTracePath());
    return true;
  });

  ipcMain.handle('overlord:choose-directory', async () => {
    const window = getWindow();
    const properties: Array<'openDirectory' | 'createDirectory'> = [
      'openDirectory',
      'createDirectory'
    ];
    const options = { title: 'Choose a project directory', properties };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('overlord:device-identity', () => readDesktopDeviceIdentity());

  ipcMain.handle('overlord:invoke-local-target', (_event, call: unknown) => {
    if (!call || typeof call !== 'object' || !('capability' in call) || !('input' in call)) {
      throw new Error('A local-target capability call is required.');
    }
    return invokeDesktopLocalTarget(call as Parameters<typeof invokeDesktopLocalTarget>[0]);
  });

  const RUNNER_SERVICE_ACTIONS: readonly RunnerServiceAction[] = [
    'status',
    'install',
    'start',
    'stop',
    'restart',
    'uninstall'
  ];
  ipcMain.handle('overlord:runner-service:invoke', (_event, payload: unknown) => {
    const action =
      payload && typeof payload === 'object' && 'action' in payload
        ? (payload as { action?: unknown }).action
        : undefined;
    if (
      typeof action !== 'string' ||
      !RUNNER_SERVICE_ACTIONS.includes(action as RunnerServiceAction)
    ) {
      throw new Error('A valid runner-service action is required.');
    }
    const noStart =
      payload && typeof payload === 'object' && (payload as { noStart?: unknown }).noStart === true;
    return runRunnerServiceControl({
      action: action as RunnerServiceAction,
      resolver: desktopCliResolver,
      backendUrl: activeBackendUrl(getShellOrigin()),
      extraArgs: action === 'install' && noStart ? ['--no-start'] : []
    });
  });

  ipcMain.handle('overlord:write-project-metadata', async (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Project metadata payload is required.');
    }
    const {
      directoryPath,
      projectId,
      projectName,
      resourceId,
      resourceKey,
      executionTargetId,
      isPrimary
    } = payload as {
      directoryPath?: unknown;
      projectId?: unknown;
      projectName?: unknown;
      resourceId?: unknown;
      resourceKey?: unknown;
      executionTargetId?: unknown;
      isPrimary?: unknown;
    };
    if (
      typeof directoryPath !== 'string' ||
      !path.isAbsolute(directoryPath) ||
      typeof projectId !== 'string' ||
      projectId.length === 0 ||
      typeof resourceId !== 'string' ||
      resourceId.length === 0 ||
      !(resourceKey === undefined || resourceKey === null || typeof resourceKey === 'string') ||
      !(projectName === undefined || projectName === null || typeof projectName === 'string') ||
      !(
        executionTargetId === undefined ||
        executionTargetId === null ||
        typeof executionTargetId === 'string'
      ) ||
      typeof isPrimary !== 'boolean'
    ) {
      throw new Error(
        'Valid directoryPath, projectId, resourceId, optional executionTargetId, and isPrimary are required.'
      );
    }

    const result = await invokeDesktopLocalTarget({
      capability: 'writeProjectMetadata',
      input: {
        directoryPath,
        projectId,
        projectName,
        resourceId,
        resourceKey,
        executionTargetId,
        isPrimary
      }
    });
    if (!result.ok) {
      throw new Error(result.message);
    }
    return true;
  });

  // Open an external URL in the system browser. Only http(s) is allowed so the
  // renderer can never ask us to launch arbitrary schemes (file:, etc.).
  ipcMain.handle('overlord:open-external', async (_event, url: unknown) => {
    if (typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    } catch {
      return false;
    }
    await shell.openExternal(url);
    return true;
  });

  ipcMain.handle('overlord:open-codex-conversation', (event, payload: unknown) =>
    openCodexConversation({
      payload,
      isTrustedSender: () => isShellSender(event),
      platform: process.platform,
      readApi: async path => {
        const active = getPublicActiveBackend({ shellOrigin: getShellOrigin() });
        const token = active.mode === 'remote' ? readSessionTokenForProfile(active.id) : null;
        if (active.mode === 'remote' && !token) return null;
        const response = await event.sender.session.fetch(new URL(path, active.apiBaseUrl).href, {
          credentials: active.mode === 'local' ? 'include' : 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(5_000),
          headers: token
            ? {
                Authorization: `Bearer ${token}`,
                'x-overlord-device-fingerprint': readDesktopDeviceIdentity().deviceFingerprint
              }
            : undefined
        });
        return response.ok ? response.json() : null;
      },
      openExternal: url => shell.openExternal(url)
    })
  );

  ipcMain.handle('overlord:show-notification', (_event, payload: unknown) => {
    if (!Notification.isSupported()) return false;
    if (!payload || typeof payload !== 'object') return false;

    const { title, body, soundUrl } = payload as {
      title?: unknown;
      body?: unknown;
      soundUrl?: unknown;
    };
    if (typeof title !== 'string' || title.trim().length === 0) return false;
    if (typeof body !== 'string' || body.trim().length === 0) return false;

    // When the status carries its own sound, the renderer plays that chime, so
    // the native toast is silenced to avoid a doubled cue; otherwise the OS
    // default notification sound plays.
    const hasCustomSound = typeof soundUrl === 'string' && soundUrl.trim().length > 0;
    new Notification({
      title: title.slice(0, 120),
      body: body.slice(0, 500),
      silent: hasCustomSound
    }).show();
    return true;
  });

  ipcMain.handle('overlord:set-native-theme-source', (_event, source: unknown) => {
    if (!isNativeThemeSource(source)) return false;
    setNativeThemeSource(source);
    return true;
  });

  ipcMain.handle('overlord:updates:get-status', () => updater.getStatus());
  ipcMain.handle('overlord:updates:check', () => updater.checkForUpdates());
  ipcMain.handle('overlord:updates:install', () => updater.installDownloadedUpdate());

  ipcMain.handle('overlord:cli-updates:get-status', () => cliUpdater.getStatus());
  ipcMain.handle('overlord:cli-updates:check', () => cliUpdater.checkForUpdates());
  ipcMain.handle('overlord:cli-updates:update', () => cliUpdater.runUpdate());

  const requireLocalShell = (event: Electron.IpcMainInvokeEvent) => {
    requireShell(event);
    if (getPublicActiveBackend({ shellOrigin: getShellOrigin() }).mode !== 'local') {
      throw new Error('Local backend settings are available only in Local mode.');
    }
  };
  // The renderer can write or remove the local key, but never read it back.
  // Only the trusted main document may access these handlers.
  ipcMain.handle('overlord:local-openrouter:status', event => {
    requireLocalShell(event);
    return { configured: getLocalOpenRouterKey() !== null };
  });
  ipcMain.handle('overlord:local-openrouter:set', (event, value: unknown) => {
    requireLocalShell(event);
    if (typeof value !== 'string' || value.length > 4096)
      throw new Error('Invalid OpenRouter key.');
    setLocalOpenRouterKey(value);
    return true;
  });
  ipcMain.handle('overlord:local-openrouter:clear', event => {
    requireLocalShell(event);
    clearLocalOpenRouterKey();
    return true;
  });

  ipcMain.handle('overlord:backend:get-active', () =>
    getPublicActiveBackend({ shellOrigin: getShellOrigin() })
  );

  ipcMain.handle('overlord:backend:list', () =>
    listPublicBackends({ shellOrigin: getShellOrigin() })
  );

  ipcMain.handle(
    'overlord:backend:add',
    (_event, payload: { label?: unknown; backendUrl?: unknown }) => {
      if (typeof payload?.label !== 'string' || typeof payload?.backendUrl !== 'string') {
        throw new Error('Backend label and URL are required.');
      }
      return addRemoteBackend({ label: payload.label, backendUrl: payload.backendUrl });
    }
  );

  ipcMain.handle('overlord:backend:remove', (_event, id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Backend profile id is required.');
    }
    removeRemoteBackend(id);
    return true;
  });

  ipcMain.handle('overlord:backend:switch', async (_event, id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Backend profile id is required.');
    }
    const controller = getBackendController();
    if (!controller) {
      throw new Error('Backend controller is not ready.');
    }
    await switchActiveBackend({ id, controller });
    return getPublicActiveBackend({ shellOrigin: getShellOrigin() });
  });

  ipcMain.handle('overlord:backend:get-session-token', (_event, profileId: unknown) => {
    if (typeof profileId !== 'string' || profileId.length === 0) return null;
    return readSessionTokenForProfile(profileId);
  });

  ipcMain.handle(
    'overlord:backend:set-session-token',
    (_event, payload: { profileId?: unknown; token?: unknown }) => {
      if (typeof payload?.profileId !== 'string' || typeof payload?.token !== 'string') {
        throw new Error('Profile id and token are required.');
      }
      writeSessionTokenForProfile({ profileId: payload.profileId, token: payload.token });
      const active = getPublicActiveBackend({ shellOrigin: getShellOrigin() });
      if (active.id === payload.profileId) {
        syncSessionTokenToCliAuth({
          profileId: payload.profileId,
          token: payload.token,
          backendUrl: active.apiBaseUrl
        });
      }
      return true;
    }
  );

  ipcMain.handle('overlord:backend:clear-session-token', (_event, profileId: unknown) => {
    if (typeof profileId !== 'string' || profileId.length === 0) return false;
    const active = getPublicActiveBackend({ shellOrigin: getShellOrigin() });
    clearSessionTokenForProfile(profileId);
    if (active.id === profileId) {
      syncSessionTokenToCliAuth({ profileId, token: '', backendUrl: active.apiBaseUrl });
    }
    return true;
  });

  ipcMain.handle('overlord:quick-task:get-hotkey', () => ({
    accelerator: getStoredQuickTaskHotkey(),
    defaultAccelerator: DEFAULT_QUICK_TASK_HOTKEY
  }));

  ipcMain.handle('overlord:quick-task:set-hotkey', (_event, accelerator: unknown) => {
    if (typeof accelerator !== 'string') {
      return { ok: false, accelerator: getStoredQuickTaskHotkey(), error: 'Invalid accelerator' };
    }
    return registerQuickTaskHotkey({ preloadPath, accelerator });
  });

  ipcMain.handle('overlord:quick-task:close', event => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) {
      window.hide();
    } else {
      hideQuickTaskWindow();
    }
    return true;
  });

  ipcMain.handle('overlord:quick-task:set-height', (_event, height: unknown) => {
    if (typeof height === 'number' && Number.isFinite(height)) {
      setQuickTaskWindowSize(height);
    }
    return true;
  });

  ipcMain.handle(
    'overlord:quick-task:set-bounds',
    (_event, args: { height: number; barOffsetTop: number }) => {
      if (
        args &&
        typeof args.height === 'number' &&
        Number.isFinite(args.height) &&
        typeof args.barOffsetTop === 'number' &&
        Number.isFinite(args.barOffsetTop)
      ) {
        setQuickTaskWindowBounds(args);
      }
      return true;
    }
  );
}
