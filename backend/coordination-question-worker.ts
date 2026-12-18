import type { DatabaseClient } from '@overlord/database';

import {
  COORDINATION_QUESTION_DUE_JOB_TYPE,
  processDueQuestion
} from '../packages/core/service/mailbox.ts';
import type { ClaimedWorkerJob } from '../packages/core/service/worker-jobs.ts';

import { requireDatabaseClient } from './db.ts';
import { WorkerJobPoller } from './worker-job-poller.ts';

function messageIdOf(payloadJson: string): string | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    return typeof payload.messageId === 'string' && payload.messageId ? payload.messageId : null;
  } catch {
    return null;
  }
}

/**
 * Checks a blocking coordinator question once it is due (ADR 0177). The
 * service sends the owner one content-free notice when neither an answer nor a
 * worker escalation exists, and never creates a decision. Logs carry no IDs or
 * message content.
 */
export class CoordinationQuestionWorker extends WorkerJobPoller {
  constructor() {
    super({
      workerIdPrefix: 'coordination-question',
      jobTypes: [COORDINATION_QUESTION_DUE_JOB_TYPE],
      logPrefix: 'coordination-question-worker',
      pollIntervalMs: 15_000
    });
  }

  protected databaseClient(): DatabaseClient {
    return requireDatabaseClient();
  }

  protected async processJob(db: DatabaseClient, job: ClaimedWorkerJob): Promise<void> {
    const messageId = messageIdOf(job.payload_json);
    if (!messageId) {
      await this.finishJob(db, job, 'failed', 'Malformed coordination question payload');
      return;
    }
    await processDueQuestion(db, messageId);
    await this.finishJob(db, job);
  }
}

export const coordinationQuestionWorker = new CoordinationQuestionWorker();
