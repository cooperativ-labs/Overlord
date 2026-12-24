import type {
  CliUpdateState as SharedCliUpdateState,
  CliUpdateStatus as SharedCliUpdateStatus,
  DesktopBackendInfo as SharedDesktopBackendInfo,
  DesktopBackendMode as SharedDesktopBackendMode,
  DesktopBackendProfile as SharedDesktopBackendProfile,
  DesktopCliInfo as SharedDesktopCliInfo,
  DesktopPerformanceCaptureStatus as SharedDesktopPerformanceCaptureStatus,
  DesktopUpdateState as SharedDesktopUpdateState,
  DesktopUpdateStatus as SharedDesktopUpdateStatus,
  OverlordBridge,
  RunnerServiceControlResult as SharedRunnerServiceControlResult
} from '../lib/local-target-types.ts';

// The bridge shape is defined once in
// `packages/core/service/local-target/desktop-bridge-contract.ts` and implemented
// by `desktop/src/preload.ts`. The aliases below keep the existing global names.
declare global {
  type DesktopPerformanceCaptureStatus = SharedDesktopPerformanceCaptureStatus;
  type DesktopUpdateState = SharedDesktopUpdateState;
  type DesktopUpdateStatus = SharedDesktopUpdateStatus;
  type CliUpdateState = SharedCliUpdateState;
  type CliUpdateStatus = SharedCliUpdateStatus;
  type DesktopCliInfo = SharedDesktopCliInfo;
  type RunnerServiceControlResult = SharedRunnerServiceControlResult;
  type DesktopBackendMode = SharedDesktopBackendMode;
  type DesktopBackendInfo = SharedDesktopBackendInfo;
  type DesktopBackendProfile = SharedDesktopBackendProfile;
  type OverlordDesktopBridge = OverlordBridge;

  interface Window {
    /** Absent in a plain browser; every member is present in the bundled desktop shell. */
    overlord?: OverlordBridge;
  }
}
