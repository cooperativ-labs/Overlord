import type {
  OpenCodexConversationRequest,
  OpenCodexConversationResult
} from '@overlord/contract';

declare global {
  type DesktopPerformanceCaptureStatus = {
    state: 'idle' | 'recording' | 'ready' | 'error';
    endsAt: string | null;
    message: string | null;
  };
  type DesktopUpdateState =
    | 'idle'
    | 'checking'
    | 'available'
    | 'not-available'
    | 'downloading'
    | 'downloaded'
    | 'error'
    | 'unsupported';

  type DesktopUpdateStatus = {
    state: DesktopUpdateState;
    currentVersion: string;
    availableVersion: string | null;
    message: string | null;
    progressPercent: number | null;
  };

  type CliUpdateState =
    | 'idle'
    | 'checking'
    | 'available'
    | 'not-available'
    | 'updating'
    | 'error'
    | 'unsupported';

  type CliUpdateStatus = {
    state: CliUpdateState;
    currentVersion: string | null;
    latestVersion: string | null;
    updateAvailable: boolean;
    message: string | null;
    updateCommand: string;
  };

  /** Parsed result of a `ovld runner service <action>` control command. */
  type RunnerServiceControlResult = {
    ok: boolean;
    status: Record<string, unknown> | null;
    error: string | null;
  };

  type DesktopBackendMode = 'local' | 'remote';

  type DesktopBackendInfo = {
    id: string;
    label: string;
    mode: DesktopBackendMode;
    backendUrl: string;
    apiBaseUrl: string;
    shellOrigin: string;
  };

  type DesktopBackendProfile = {
    id: string;
    label: string;
    mode: DesktopBackendMode;
    backendUrl: string;
  };

  type OverlordDesktopBridge = {
    diagnostics?: {
      getStatus: () => Promise<DesktopPerformanceCaptureStatus>;
      record: () => Promise<DesktopPerformanceCaptureStatus>;
      reveal: () => Promise<boolean>;
    };
    isDesktop: true;
    platform: NodeJS.Platform;
    version: string | null;
    chooseDirectory: () => Promise<string | null>;
    getDeviceIdentity?: () => Promise<{
      deviceFingerprint: string;
      deviceLabel: string;
      devicePlatform: string;
    }>;
    invokeLocalTarget?: (
      call: import('../lib/local-target-types.ts').LocalTargetBridgeCall
    ) => Promise<import('../lib/local-target-types.ts').CapabilityResult<unknown>>;
    writeProjectMetadata?: (payload: {
      directoryPath: string;
      projectId: string;
      projectName?: string | null;
      resourceId: string;
      resourceKey?: string | null;
      executionTargetId?: string | null;
      isPrimary: boolean;
    }) => Promise<boolean>;
    runnerService?: {
      getStatus: () => Promise<RunnerServiceControlResult>;
      install: (opts?: { noStart?: boolean }) => Promise<RunnerServiceControlResult>;
      start: () => Promise<RunnerServiceControlResult>;
      stop: () => Promise<RunnerServiceControlResult>;
      restart: () => Promise<RunnerServiceControlResult>;
      uninstall: () => Promise<RunnerServiceControlResult>;
    };
    openExternal: (url: string) => Promise<boolean>;
    openCodexConversation?: (
      request: OpenCodexConversationRequest
    ) => Promise<OpenCodexConversationResult>;
    revealInFinder: (path: string) => Promise<boolean>;
    showNotification?: (payload: {
      title: string;
      body: string;
      tag?: string;
      /** URL of a bundled audio asset to play with the toast; omitted → platform default. */
      soundUrl?: string;
    }) => Promise<boolean>;
    setNativeThemeSource?: (source: 'light' | 'dark' | 'system') => Promise<boolean>;
    quickTask?: {
      getHotkey: () => Promise<{ accelerator: string; defaultAccelerator: string }>;
      setHotkey: (
        accelerator: string
      ) => Promise<{ ok: boolean; accelerator: string; error?: string }>;
      close: () => Promise<void>;
      setHeight: (height: number) => Promise<void>;
      setBounds?: (args: { height: number; barOffsetTop: number }) => Promise<void>;
      onShown: (callback: () => void) => () => void;
    };
    onNavigate?: (callback: (route: string) => void) => () => void;
    updates: {
      getStatus: () => Promise<DesktopUpdateStatus>;
      check: () => Promise<DesktopUpdateStatus>;
      install: () => Promise<DesktopUpdateStatus>;
      onStatus: (callback: (status: DesktopUpdateStatus) => void) => () => void;
    };
    cliUpdates?: {
      getStatus: () => Promise<CliUpdateStatus>;
      check: () => Promise<CliUpdateStatus>;
      update: () => Promise<CliUpdateStatus>;
      onStatus: (callback: (status: CliUpdateStatus) => void) => () => void;
    };
    localOpenRouter?: {
      status: () => Promise<{ configured: boolean }>;
      set: (key: string) => Promise<boolean>;
      clear: () => Promise<boolean>;
    };
    getActiveBackend?: () => Promise<DesktopBackendInfo>;
    listBackends?: () => Promise<DesktopBackendProfile[]>;
    addBackend?: (payload: { label: string; backendUrl: string }) => Promise<DesktopBackendProfile>;
    removeBackend?: (id: string) => Promise<boolean>;
    switchBackend?: (id: string) => Promise<DesktopBackendInfo>;
    getSessionToken?: (profileId: string) => Promise<string | null>;
    setSessionToken?: (payload: { profileId: string; token: string }) => Promise<boolean>;
    clearSessionToken?: (profileId: string) => Promise<boolean>;
  };

  interface Window {
    overlord?: OverlordDesktopBridge;
  }
}
