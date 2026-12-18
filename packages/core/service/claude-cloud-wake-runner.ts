import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

import {
  inboxAlert,
  claudeWakeDisabled,
  isClaudeCloudConversation
} from './claude-cloud-wake-policy.ts';

export type ClaudeWakeInput =
  | {
      operation: 'latch';
      route: import('./latch-wake.ts').LiveRoute;
      deadline: string;
      wakeId: string;
      delivered?: boolean;
    }
  | { operation: 'account'; deadline: string }
  | {
      operation: 'alert';
      deadline: string;
      conversation: string;
      account: string;
      wakeId: string;
      delivered?: boolean;
    };

export type ClaudeWakeResult =
  | { outcome: 'account'; account: string }
  | { outcome: 'sent'; held?: boolean }
  | {
      outcome: 'polling' | 'unavailable' | 'refused' | 'uncertain' | 'disabled' | 'account_changed';
    };

const run = promisify(execFile);

export async function executeClaudeCloudWake(
  input: Record<string, unknown>
): Promise<ClaudeWakeResult> {
  const deadline = typeof input.deadline === 'string' ? Date.parse(input.deadline) : NaN;
  if (!Number.isFinite(deadline) || deadline <= Date.now() || process.platform !== 'darwin')
    return { outcome: 'unavailable' };
  if (claudeWakeDisabled()) return { outcome: 'disabled' };
  if (
    input.operation !== 'account' &&
    (input.operation !== 'alert' ||
      !isClaudeCloudConversation(input.conversation) ||
      typeof input.account !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.account) ||
      typeof input.wakeId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(input.wakeId))
  )
    return { outcome: 'refused' };

  const env = { ...process.env };
  // Resolve only the signed-in desktop account. Inherited agent/API credentials
  // can select a different account between auth status and the cloud command.
  for (const key of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$)/.test(key)) delete env[key];
  }
  const home = homedir();
  env.PATH = [env.PATH, join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
    .filter(Boolean)
    .join(delimiter);
  const options = { cwd: home, env, timeout: 10_000, maxBuffer: 64 * 1024 };
  let account: string;
  try {
    const { stdout } = await run('claude', ['auth', 'status', '--json'], options);
    const status = JSON.parse(stdout);
    if (status.loggedIn !== true || typeof status.email !== 'string' || !status.email.trim())
      return { outcome: 'unavailable' };
    account = createHash('sha256')
      .update(JSON.stringify([status.email.trim().toLowerCase(), status.orgId ?? null]))
      .digest('hex');
  } catch {
    return { outcome: 'unavailable' };
  }
  if (input.operation === 'account') return { outcome: 'account', account };
  if (account !== input.account) return { outcome: 'account_changed' };
  if (claudeWakeDisabled()) return { outcome: 'disabled' };
  if (deadline <= Date.now()) return { outcome: 'unavailable' };

  try {
    const { stdout } = await run(
      'claude',
      [
        '-p',
        inboxAlert(input.delivered, String(input.wakeId)),
        '--cloud',
        String(input.conversation),
        '--output-format',
        'json'
      ],
      { ...options, timeout: Math.min(options.timeout, deadline - Date.now()) }
    );
    const result = JSON.parse(stdout);
    return {
      outcome: result.ok === true && result.session_id === input.conversation ? 'sent' : 'uncertain'
    };
  } catch (error) {
    const failure = error as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string };
    if (failure.code === 'ENOENT') return { outcome: 'unavailable' };
    if (failure.code === 1 && !failure.killed) {
      const output = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
      if (/ECONNREFUSED|cloud sessions need a claude\.ai sign-in/i.test(output))
        return { outcome: 'unavailable' };
      if (
        /invalid session ID|session not found:|is archived and cannot accept new messages/i.test(
          output
        )
      )
        return { outcome: 'refused' };
    }
    return { outcome: 'uncertain' };
  }
}
