import type { DatabaseClient } from '@overlord/database';

import { expireLostChannels } from '../packages/core/service/agent-session/channels.ts';
import { releaseExpiredRequests } from '../packages/core/service/agent-session/requests.ts';
import type { WorkspaceContext } from '../packages/core/service/context.ts';
import { nowIso } from '../packages/core/service/util.ts';

import { PollLoop } from './poll-loop.ts';

export class AgentSessionSweepWorker extends PollLoop {
  constructor(private readonly databaseClient: () => DatabaseClient) {
    // Poll more often than the 15-second supervisor heartbeat and the 20-second waiter lease.
    super({ intervalMs: 10_000, logPrefix: 'agent-session-sweep', unref: true, runOnStart: true });
  }

  protected async runOnce(): Promise<void> {
    const db = this.databaseClient();
    const now = nowIso();
    const workspaces = await db.all<WorkspaceContext>(
      'SELECT id, slug, name FROM workspaces WHERE deleted_at IS NULL'
    );
    for (const workspace of workspaces) {
      try {
        const ctx = { db, workspace, actorWorkspaceUserId: null, source: 'webapp' as const };
        // Release a closing channel's requests together with the channel transition.
        await expireLostChannels({ ctx, now });
        await releaseExpiredRequests({ ctx, now });
      } catch (error) {
        console.error('[agent-session-sweep] workspace sweep failed', {
          workspaceId: workspace.id,
          error
        });
      }
    }
  }
}
