import { dispatchClaudeWakes } from '../packages/core/service/claude-cloud-wake.ts';

import { requireDatabaseClient } from './db.ts';
import { PollLoop } from './poll-loop.ts';

class ClaudeWakeWorker extends PollLoop<void> {
  constructor() {
    super({ intervalMs: 2_000, logPrefix: 'claude-wake', unref: true });
  }

  protected runOnce() {
    return dispatchClaudeWakes(requireDatabaseClient());
  }

  protected onPollError() {
    console.error('[claude-wake] poll failed');
  }
}

export const claudeWakeWorker = new ClaudeWakeWorker();
