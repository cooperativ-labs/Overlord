import { missionDisplayIdFromObjectiveRef } from '@overlord/contract';

import { flagValue } from '../args.js';
import { CliError } from '../errors.js';
import { printJson } from '../output.js';

import { asRecord, type ManagementCommand } from './shared.js';

export async function runRequestsCommand({
  runtime,
  parsed,
  json
}: ManagementCommand): Promise<void> {
  const sub = parsed.positional[0];
  if (!sub) {
    const objectiveRef = flagValue(parsed.flags, '--objective-id');
    const missionId =
      flagValue(parsed.flags, '--mission-id') ?? missionDisplayIdFromObjectiveRef(objectiveRef);
    const params = new URLSearchParams();
    if (missionId) params.set('missionId', missionId);
    if (objectiveRef) params.set('objectiveId', objectiveRef);
    const query = params.size > 0 ? `?${params.toString()}` : '';
    const result = await runtime.backend.get<{ requests: unknown[] }>(
      `/api/agent-requests${query}`
    );
    if (json) printJson(result);
    else {
      for (const item of result.requests) {
        const request = asRecord(item);
        console.log(
          `${request.id}\t${request.status}\t${request.kind}\t${request.summary}\trev ${request.revision}`
        );
      }
    }
    return;
  }
  if (sub !== 'resolve') {
    throw new CliError({
      message:
        'Usage: ovld requests [--json] | ovld requests resolve <id> --revision <n> --decision allow|deny|ask [--text <text>]'
    });
  }
  const requestId = parsed.positional[1];
  const revision = Number(flagValue(parsed.flags, '--revision'));
  const decision = flagValue(parsed.flags, '--decision');
  if (
    !requestId ||
    !Number.isInteger(revision) ||
    !decision ||
    !['allow', 'deny', 'ask'].includes(decision)
  ) {
    throw new CliError({
      message:
        'Usage: ovld requests resolve <id> --revision <n> --decision allow|deny|ask [--text <text>]'
    });
  }
  const text = flagValue(parsed.flags, '--text');
  const result = await runtime.backend.post<unknown>({
    path: `/api/agent-requests/${encodeURIComponent(requestId)}/resolve`,
    body: {
      expectedRevision: revision,
      resolution: { decision, ...(text ? { text } : {}) }
    }
  });
  if (json) printJson(result);
  else {
    const record = asRecord(result);
    console.log(
      record.resolved === true ? 'Decision submitted.' : 'Request was already resolved or released.'
    );
  }
}
