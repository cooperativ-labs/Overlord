// Type-only contract for the `window.overlord` preload bridge (the Desktop Shell
// <-> SPA boundary). The preload implementation (`desktop/src/preload.ts`) is
// typed against `OverlordBridge`, and the webapp types `window.overlord` with
// it, so the two sides cannot drift. Every member below is always present in the
// bundled shell; only `window.overlord` itself is optional (a plain browser has
// no bridge). Keep this file free of runtime code and of Electron/DOM imports.

import type { OpenCodexConversationRequest, OpenCodexConversationResult } from '@overlord/contract';

import type { LocalTargetBridgeCall } from './desktop-bridge.ts';
import type { CapabilityResult } from './types.ts';

export type DesktopPerformanceCaptureStatus = {
  state: 'idle' | 'recording' | 'ready' | 'error';
  endsAt: string | null;
  message: string | null;
};

export type DesktopUpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error'
  | 'unsupported';

export type DesktopUpdateStatus = {
  state: DesktopUpdateState;
  currentVersion: string;
  availableVersion: string | null;
  message: string | null;
  progressPercent: number | null;
};

export type CliUpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'updating'
  | 'error'
  | 'unsupported';

/** An `ovld` the shell runs: the one installed on this machine, or the app's own copy. */
export type DesktopCliInfo = {
  source: 'installed' | 'bundled';
  path: string;
  version: string | null;
  /** Why the shell passed over an installed CLI, when it did. */
  note: string | null;
};

export type CliUpdateStatus = {
  state: CliUpdateState;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  message: string | null;
  updateCommand: string;
  /** The CLI in use. Null until the first check; absent in shells that do not report it. */
  cli?: DesktopCliInfo | null;
};

/** Parsed result of a `ovld runner service <action>` control command. */
export type RunnerServiceControlResult = {
  ok: boolean;
  /** Parsed `--json` payload from the CLI, when the command produced one. */
  status: Record<string, unknown> | null;
  /** Populated when the command failed or its output could not be parsed. */
  error: string | null;
  /** The CLI that ran the command. Absent in shells that do not report it. */
  cli?: DesktopCliInfo | null;
};

export type DesktopBackendMode = 'local' | 'remote';

export type DesktopBackendInfo = {
  id: string;
  label: string;
  mode: DesktopBackendMode;
  backendUrl: string;
  apiBaseUrl: string;
  shellOrigin: string;
};

export type DesktopBackendProfile = {
  id: string;
  label: string;
  mode: DesktopBackendMode;
  backendUrl: string;
};

export type DesktopDeviceIdentity = {
  deviceFingerprint: string;
  deviceLabel: string;
  devicePlatform: string;
};

export type OverlordBridge = {
  /** Marks that the SPA is running inside the desktop shell. */
  isDesktop: true;
  platform: NodeJS.Platform;
  diagnostics: {
    getStatus: () => Promise<DesktopPerformanceCaptureStatus>;
    record: () => Promise<DesktopPerformanceCaptureStatus>;
    reveal: () => Promise<boolean>;
  };
  /** Open the native directory picker; resolves to an absolute path or null. */
  chooseDirectory: () => Promise<string | null>;
  /** Stable device fingerprint for this machine (matches the CLI runner). */
  getDeviceIdentity: () => Promise<DesktopDeviceIdentity>;
  /** Unified local-target capability bridge for checkout-local git/fs work. */
  invokeLocalTarget: (call: LocalTargetBridgeCall) => Promise<CapabilityResult<unknown>>;
  /** Write local `.overlord/project.json` metadata for a linked checkout. */
  writeProjectMetadata: (payload: {
    directoryPath: string;
    projectId: string;
    projectName?: string | null;
    resourceId: string;
    resourceKey?: string | null;
    executionTargetId?: string | null;
    isPrimary: boolean;
  }) => Promise<boolean>;
  /** Control the CLI-owned persistent runner service. */
  runnerService: {
    getStatus: () => Promise<RunnerServiceControlResult>;
    install: (opts?: { noStart?: boolean }) => Promise<RunnerServiceControlResult>;
    start: () => Promise<RunnerServiceControlResult>;
    stop: () => Promise<RunnerServiceControlResult>;
    restart: () => Promise<RunnerServiceControlResult>;
    uninstall: () => Promise<RunnerServiceControlResult>;
  };
  /** Open an http(s) URL in the system browser. */
  openExternal: (url: string) => Promise<boolean>;
  openCodexConversation: (
    request: OpenCodexConversationRequest
  ) => Promise<OpenCodexConversationResult>;
  /** Show a native desktop notification. */
  showNotification: (payload: {
    title: string;
    body: string;
    tag?: string;
    /** URL of a bundled audio asset to play with the toast; omitted → platform default. */
    soundUrl?: string;
  }) => Promise<boolean>;
  /** Sync Electron nativeTheme with the SPA theme (macOS vibrancy follows this). */
  setNativeThemeSource: (source: 'light' | 'dark' | 'system') => Promise<boolean>;
  quickTask: {
    getHotkey: () => Promise<{ accelerator: string; defaultAccelerator: string }>;
    setHotkey: (
      accelerator: string
    ) => Promise<{ ok: boolean; accelerator: string; error?: string }>;
    close: () => Promise<void>;
    setHeight: (height: number) => Promise<void>;
    setBounds: (args: { height: number; barOffsetTop: number }) => Promise<void>;
    onShown: (callback: () => void) => () => void;
  };
  /** Subscribe to validated shell-local navigation requested by a deep link. */
  onNavigate: (callback: (route: string) => void) => () => void;
  updates: {
    getStatus: () => Promise<DesktopUpdateStatus>;
    check: () => Promise<DesktopUpdateStatus>;
    install: () => Promise<DesktopUpdateStatus>;
    onStatus: (callback: (status: DesktopUpdateStatus) => void) => () => void;
  };
  cliUpdates: {
    getStatus: () => Promise<CliUpdateStatus>;
    check: () => Promise<CliUpdateStatus>;
    update: () => Promise<CliUpdateStatus>;
    onStatus: (callback: (status: CliUpdateStatus) => void) => () => void;
  };
  localOpenRouter: {
    status: () => Promise<{ configured: boolean }>;
    set: (key: string) => Promise<boolean>;
    clear: () => Promise<boolean>;
  };
  getActiveBackend: () => Promise<DesktopBackendInfo>;
  listBackends: () => Promise<DesktopBackendProfile[]>;
  addBackend: (payload: { label: string; backendUrl: string }) => Promise<DesktopBackendProfile>;
  removeBackend: (id: string) => Promise<boolean>;
  switchBackend: (id: string) => Promise<DesktopBackendInfo>;
  getSessionToken: (profileId: string) => Promise<string | null>;
  setSessionToken: (payload: { profileId: string; token: string }) => Promise<boolean>;
  clearSessionToken: (profileId: string) => Promise<boolean>;
};
