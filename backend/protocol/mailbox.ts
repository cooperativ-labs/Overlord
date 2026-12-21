import { PERMISSIONS } from '@overlord/auth';

import { resolveMissionId } from '../../packages/core/service/context.ts';
import {
  acknowledgeMailbox,
  type MailboxActor,
  readMailboxInbox,
  readMailboxThread,
  sendMailboxMessage
} from '../../packages/core/service/mailbox.ts';
import { ApiError } from '../errors.ts';

import {
  coordinatorKeyInput,
  exclusiveTextInput,
  integerFlag,
  missionRefFlag,
  optionalBooleanFlag,
  type ProtocolRequestBody,
  type SubcommandTable
} from './flags.ts';

function invalid() {
  return new ApiError(400, 'Invalid mailbox input', undefined, 'invalid_input');
}

function value(body: ProtocolRequestBody, name: string) {
  const flag = body.flags?.[name];
  if (flag === undefined) return undefined;
  if (typeof flag !== 'string' || !flag.trim() || flag.includes('\0')) throw invalid();
  return flag;
}

function mailboxCoordinatorKey(body: ProtocolRequestBody) {
  const key = coordinatorKeyInput(body, invalid);
  if (key === '') throw invalid();
  return key;
}

function actor(body: ProtocolRequestBody): MailboxActor {
  const sessionKey = value(body, '--session-key');
  const coordinatorKey = mailboxCoordinatorKey(body);
  if (Boolean(sessionKey) === Boolean(coordinatorKey)) throw invalid();
  return sessionKey ? { sessionKey } : { coordinatorKey: coordinatorKey! };
}

function page(body: ProtocolRequestBody) {
  value(body, '--limit');
  return {
    cursor: value(body, '--cursor'),
    limit: integerFlag(body, '--limit', { min: 1, max: 50 }) ?? 50
  };
}

function operation(handler: SubcommandTable[string]['handler']) {
  return {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied' as const,
    privateResponse: true as const,
    handler
  };
}

export const mailboxSubcommands: SubcommandTable = {
  'send-message': operation(async (ctx, body) => {
    const who = actor(body);
    const operationId = value(body, '--operation-id');
    const to = value(body, '--to');
    const kind = body.flags?.['--kind'];
    const content = exclusiveTextInput(body, '--body', '--body-file', invalid);
    if (!operationId || !to || typeof kind !== 'string' || !kind || content === undefined)
      throw invalid();
    const inReplyTo = value(body, '--in-reply-to');
    const needsReply = optionalBooleanFlag(body, '--needs-reply', invalid);
    const blocking = optionalBooleanFlag(body, '--blocking', invalid);
    const mission = await resolveMissionId(ctx, missionRefFlag(body));
    return sendMailboxMessage(ctx, mission.id, who, {
      operationId,
      to,
      kind,
      body: content,
      inReplyTo,
      needsReply,
      blocking
    });
  }),
  inbox: operation(async (ctx, body) => {
    const who = actor(body);
    const paging = page(body);
    value(body, '--wait-ms');
    const waitMs = integerFlag(body, '--wait-ms', { min: 0, max: 5000 }) ?? 0;
    const mission = await resolveMissionId(ctx, missionRefFlag(body));
    return readMailboxInbox(ctx, mission.id, who, { ...paging, waitMs });
  }),
  ack: operation(async (ctx, body) => {
    const who = actor(body);
    let ids: unknown;
    try {
      ids = JSON.parse(
        exclusiveTextInput(body, '--message-ids-json', '--message-ids-file', invalid) ?? ''
      );
    } catch {
      throw invalid();
    }
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 50 ||
      ids.some(id => typeof id !== 'string' || !id.trim() || id.includes('\0')) ||
      new Set(ids).size !== ids.length
    )
      throw invalid();
    const mission = await resolveMissionId(ctx, missionRefFlag(body));
    return acknowledgeMailbox(ctx, mission.id, who, ids);
  }),
  thread: operation(async (ctx, body) => {
    const who = actor(body);
    const threadId = value(body, '--thread-id');
    if (!threadId) throw invalid();
    const paging = page(body);
    const mission = await resolveMissionId(ctx, missionRefFlag(body));
    return readMailboxThread(ctx, mission.id, who, threadId, paging);
  })
};
