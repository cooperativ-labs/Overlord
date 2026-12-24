import { spawn } from 'node:child_process';

const MAX_OUTPUT_CHARS = 4 * 1024 * 1024;

export type ProcessResult = {
  /** Null when the process was stopped before it exited (timeout, or `until` matched). */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

/**
 * Run a command and always settle. The child leads its own process group and is
 * killed as a group, and the result does not wait for its pipes to close after a
 * timeout: a grandchild that keeps them open (a shell start-up file that starts a
 * daemon, for example) must not leave the app waiting.
 *
 * Rejects only when the command cannot be started.
 */
export async function runProcess({
  command,
  args,
  env,
  timeoutMs,
  until
}: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Stop as soon as stdout satisfies this, without waiting for the exit. */
  until?: (stdout: string) => boolean;
}): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const ownGroup = process.platform !== 'win32';
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: ownGroup
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };
    const stop = (timedOut: boolean): void =>
      settle(() => {
        try {
          if (ownGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // The group is already gone.
        }
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ exitCode: null, stdout, stderr, timedOut });
      });
    const timer = setTimeout(() => stop(true), timeoutMs);

    child.stdout.on('data', chunk => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += String(chunk);
      if (until?.(stdout)) stop(false);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += String(chunk);
    });
    child.on('error', error => settle(() => reject(error)));
    child.on('close', exitCode =>
      settle(() => resolve({ exitCode: exitCode ?? 1, stdout, stderr, timedOut: false }))
    );
  });
}
