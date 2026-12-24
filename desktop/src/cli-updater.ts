import type { BrowserWindow } from 'electron';

import type { CliUpdateStatus } from '../../packages/core/service/local-target/desktop-bridge-contract.ts';

import {
  type CliResolver,
  describeCliFailure,
  preferredCli,
  type ResolvedCli,
  runCli
} from './cli-resolver.js';

type GetWindow = () => BrowserWindow | null;

type OvldCheckPayload = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
};

const AUTO_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const UPDATE_COMMAND = 'ovld update';
const CHECK_TIMEOUT_MS = 60_000;
const UPDATE_TIMEOUT_MS = 10 * 60_000;

export class CliUpdater {
  private status: CliUpdateStatus = {
    state: 'idle',
    currentVersion: null,
    latestVersion: null,
    updateAvailable: false,
    message: null,
    updateCommand: UPDATE_COMMAND,
    cli: null
  };

  private autoCheckTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly getWindow: GetWindow,
    private readonly resolver: CliResolver
  ) {}

  getStatus(): CliUpdateStatus {
    return { ...this.status };
  }

  startAutomaticChecks(): void {
    void this.checkForUpdates();
    this.autoCheckTimer = setInterval(() => {
      void this.checkForUpdates();
    }, AUTO_CHECK_INTERVAL_MS);
  }

  stopAutomaticChecks(): void {
    if (!this.autoCheckTimer) return;
    clearInterval(this.autoCheckTimer);
    this.autoCheckTimer = null;
  }

  async checkForUpdates(): Promise<CliUpdateStatus> {
    this.setStatus({
      state: 'checking',
      message: 'Checking for CLI updates.'
    });

    try {
      const cli = preferredCli(await this.resolver.resolve({ refresh: true }));
      if (!cli || cli.info.source === 'bundled') {
        // `ovld update` installs a global npm package. It cannot change the copy
        // inside the app, which is replaced by app updates, so offer nothing.
        this.setStatus({
          state: 'unsupported',
          currentVersion: cli?.info.version ?? null,
          latestVersion: null,
          updateAvailable: false,
          message: cli
            ? 'Using the CLI that ships with the app. It updates with the app.'
            : 'No Overlord CLI was found on this device.',
          cli: cli?.info ?? null
        });
        return this.getStatus();
      }

      this.setStatus({ currentVersion: cli.info.version, cli: cli.info });
      const payload = await runUpdateCheck(cli);
      this.setStatus({
        state: payload.updateAvailable ? 'available' : 'not-available',
        currentVersion: payload.currentVersion,
        latestVersion: payload.latestVersion,
        updateAvailable: payload.updateAvailable,
        message: payload.updateAvailable
          ? `CLI ${payload.currentVersion} can be updated to ${payload.latestVersion}.`
          : `CLI ${payload.currentVersion} is up to date.`
      });
    } catch (error) {
      this.setStatus({
        state: 'error',
        updateAvailable: false,
        message: describe(error)
      });
    }

    return this.getStatus();
  }

  async runUpdate(): Promise<CliUpdateStatus> {
    if (!this.status.updateAvailable || this.status.state === 'updating') return this.getStatus();

    this.setStatus({
      state: 'updating',
      message: 'Updating the Overlord CLI.'
    });

    try {
      const { installed } = await this.resolver.resolve();
      if (!installed) return await this.checkForUpdates();

      const result = await runCli({
        cli: installed,
        args: ['update', '--json'],
        timeoutMs: UPDATE_TIMEOUT_MS
      });
      if (result.exitCode !== 0) {
        throw new Error(`Overlord CLI update failed: ${describeCliFailure(result)}`);
      }

      const checked = await this.checkForUpdates();
      if (checked.state === 'available') {
        // npm wrote to another global folder than the one this CLI runs from.
        this.setStatus({
          state: 'error',
          message: `The update finished, but the CLI at ${checked.cli?.path ?? installed.command} is still ${checked.currentVersion}. Update it with the package manager that installed it.`
        });
      }
    } catch (error) {
      this.setStatus({
        state: 'error',
        updateAvailable: true,
        message: describe(error)
      });
    }
    return this.getStatus();
  }

  private setStatus(next: Partial<CliUpdateStatus>): void {
    this.status = { ...this.status, ...next, updateCommand: UPDATE_COMMAND };
    this.broadcastStatus();
  }

  private broadcastStatus(): void {
    const window = this.getWindow();
    if (!window || window.isDestroyed()) return;
    window.webContents.send('overlord:cli-updates:status', this.getStatus());
  }
}

async function runUpdateCheck(cli: ResolvedCli): Promise<OvldCheckPayload> {
  const result = await runCli({
    cli,
    args: ['update', '--check', '--json'],
    timeoutMs: CHECK_TIMEOUT_MS
  });
  if (result.exitCode !== 0) {
    throw new Error(`Overlord CLI check failed: ${describeCliFailure(result)}`);
  }

  try {
    return JSON.parse(result.stdout) as OvldCheckPayload;
  } catch {
    throw new Error('Overlord CLI returned invalid JSON.');
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
