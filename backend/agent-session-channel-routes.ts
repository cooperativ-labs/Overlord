import {
  type AgentSessionChannelSelfDto,
  type ClaimedAgentSessionInputDto,
  type CreatedAgentRequestDto,
  type JsonValue,
  type ReleasedAgentRequestDto
} from '@overlord/contract';
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  Router
} from 'express';

import {
  acquireWaiterLease,
  AGENT_REQUEST_KINDS,
  type AgentRequestRow,
  type AgentSessionChannelRow,
  type AgentSessionInputRow,
  appendSessionEvent,
  APPLICATION_STATES,
  authenticateChannelCredential,
  createRequest,
  DELIVERY_OUTCOMES,
  endChannel,
  getChannel,
  getInput,
  getRequest,
  heartbeatChannel,
  leaseNextInput,
  markInputAcknowledged,
  markInputEmitted,
  markInputFailed,
  markRequestResolvedElsewhere,
  readChannelLifecycle,
  recordRequestApplication,
  RELEASE_REASONS,
  type ReleaseReason,
  releaseRequestToTerminal
} from '../packages/core/service/agent-session/index.ts';
import { type ServiceContext } from '../packages/core/service/context.ts';
import { recordAttachedCodexConversation } from '../packages/core/service/conversation-links.ts';
import { ServiceError } from '../packages/core/service/errors.ts';
import { asRecord } from '../packages/core/service/execution-requests.ts';

import { optionalString } from './http/query.ts';
import { deferMalformedBody } from './http/request-validation.ts';
import { requestDto } from './agent-request-routes.ts';
import { handle as handleRoute } from './agent-session-routes.ts';
import { requireDatabaseClient } from './db.ts';

/**
 * `/api/agent-session-channels/v1/*` — the adapter route family.
 *
 * This router exists as its own file, with its own authentication, for one reason: it is a
 * **different auth family** from every other `/api` route in this process. Everything else
 * under `/api` runs behind `requireAuthenticatedSession`, which resolves a human — a Better
 * Auth session, a USER_TOKEN, or a loopback-trusted local operator. None of those may reach
 * these endpoints, and the credential these endpoints accept may not reach any of those.
 *
 * That is enforced structurally rather than by a check inside a shared handler:
 *
 *  - This router is mounted **before** `app.use('/api', requireAuthenticatedSession)`, so a
 *    request that authenticates here never runs the human middleware, and the loopback-operator
 *    fallback in particular can never grant an adapter route to an unauthenticated caller.
 *  - {@link requireChannelCredential} accepts *only* an `osc_…` channel credential. A session
 *    cookie, a `Bearer out_…` USER_TOKEN, and a `sess_…` protocol session key are all rejected
 *    with the same opaque 401 — the point is not that a user token is *insufficient*, it is
 *    that it is not a member of this credential family at all.
 *  - Every handler operates on `req.channel`, resolved from the credential. There is no
 *    channel id in any request body or path, so a compromised adapter cannot address another
 *    channel by naming one: it can only affect the channel it authenticated as.
 *
 * The inverse guard — a channel credential attempting a human route — is handled by the human
 * middleware, which does not recognize `osc_…` at all and falls through to 401.
 *
 * What a channel credential may do here is the complete list of operations below: append
 * events, create requests on its own channel, hold and release a waiter lease, claim and
 * acknowledge inputs, heartbeat, and end the channel. Notably absent: reading mission context,
 * resolving a request (that is a *human* decision — see §9 and the resolve route that lands
 * with Phase 2's RBAC), and every ordinary mission mutation.
 */

type ChannelRequest = Request & {
  channel?: AgentSessionChannelRow;
  channelContext?: ServiceContext;
};

/** Adapter payloads are small and structured; a body this size is already a bug or an attack. */
const MAX_ADAPTER_BODY_BYTES = 64 * 1024;

function extractChannelCredential(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim() || null;
  }
  return null;
}

/**
 * Resolve the caller's channel, or reject.
 *
 * Every rejection is the same opaque 401 with no detail. Distinguishing "unknown credential"
 * from "revoked" from "expired" from "channel ended" would turn this endpoint into an oracle
 * for probing credentials, and the adapter's behavior is identical in all four cases anyway:
 * stop, emit nothing, and let the harness do what it would have done without Overlord.
 */
async function requireChannelCredential(
  req: ChannelRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const rawToken = extractChannelCredential(req);
    if (!rawToken) {
      res.status(401).json({ error: 'Session channel credential required' });
      return;
    }
    const channel = await authenticateChannelCredential({
      db: requireDatabaseClient(),
      rawToken
    });
    if (!channel) {
      res.status(401).json({ error: 'Session channel credential required' });
      return;
    }
    const workspace = await requireDatabaseClient().get<{
      id: string;
      slug: string;
      name: string;
    }>(`SELECT id, slug, name FROM workspaces WHERE id = ? AND deleted_at IS NULL`, [
      channel.workspace_id
    ]);
    if (!workspace) {
      res.status(401).json({ error: 'Session channel credential required' });
      return;
    }
    req.channel = channel;
    // There is no human actor on this surface. `actorWorkspaceUserId` stays null, which is what
    // makes `resolveRequest` refuse an adapter-originated resolution outright rather than
    // attributing a human decision to nobody.
    req.channelContext = {
      db: requireDatabaseClient(),
      workspace,
      actorWorkspaceUserId: null,
      source: 'protocol'
    };
    next();
  } catch (err) {
    next(err);
  }
}

function channelScope(req: ChannelRequest): {
  ctx: ServiceContext;
  channel: AgentSessionChannelRow;
} {
  if (!req.channelContext || !req.channel) {
    throw new ServiceError('Channel scope missing', 'channel_scope_missing', 401);
  }
  return { ctx: req.channelContext, channel: req.channel };
}

/**
 * The adapter's only isolation check for a request it names by id: read it through core
 * `getRequest` (which treats a soft-deleted row as absent) and refuse another channel's row with
 * the same 404 an unknown id gets, so a credential cannot probe which ids exist elsewhere.
 */
async function channelOwnedRequest(
  req: ChannelRequest,
  requestId: string
): Promise<{ ctx: ServiceContext; channel: AgentSessionChannelRow; request: AgentRequestRow }> {
  const { ctx, channel } = channelScope(req);
  const request = await getRequest({ ctx, requestId });
  if (request.channel_id !== channel.id) {
    throw new ServiceError('Request not found', 'request_not_found', 404);
  }
  return { ctx, channel, request };
}

/** {@link channelOwnedRequest} for a session input, read through core `getInput`. */
async function channelOwnedInput(
  req: ChannelRequest,
  inputId: string
): Promise<{ ctx: ServiceContext; channel: AgentSessionChannelRow; input: AgentSessionInputRow }> {
  const { ctx, channel } = channelScope(req);
  const input = await getInput({ ctx, inputId });
  if (input.channel_id !== channel.id) {
    throw new ServiceError('Session input not found', 'input_not_found', 404);
  }
  return { ctx, channel, input };
}

/** Route handler typed to the channel scope {@link requireChannelCredential} attaches. */
function handle(fn: (req: ChannelRequest, res: Response) => Promise<unknown>): RequestHandler {
  return handleRoute<ChannelRequest>(fn);
}

function isAllowedValue<T extends string>(value: string, allowed: readonly T[]): value is T {
  return (allowed as readonly string[]).includes(value);
}

/** Adapters may not send `channel_ended`; that reason is produced internally when a channel ends. */
const ADAPTER_RELEASE_REASONS = RELEASE_REASONS.filter(
  (reason): reason is Exclude<ReleaseReason, 'channel_ended'> => reason !== 'channel_ended'
);

export function createAgentSessionChannelRouter(): Router {
  const router = Router();
  router.use(deferMalformedBody(express.json({ limit: MAX_ADAPTER_BODY_BYTES })));
  router.use((req, res, next) => {
    void requireChannelCredential(req as ChannelRequest, res, next);
  });

  /**
   * Who am I, and is my credential still good?
   *
   * The adapter calls this once at startup so a stale environment credential fails fast and
   * visibly, instead of failing silently on the first event an hour later.
   */
  router.get(
    '/self',
    handle(async req => {
      const { ctx, channel } = channelScope(req);
      const current = await getChannel({ ctx, channelId: channel.id });
      const self: AgentSessionChannelSelfDto = {
        channelId: current.id,
        state: current.state,
        bound: current.session_id !== null,
        missionId: current.mission_id,
        adapterKey: current.adapter_key,
        capabilities: JSON.parse(current.capabilities_json) as JsonValue,
        leaseExpiresAt: current.lease_expires_at
      };
      return self;
    })
  );

  router.post(
    '/heartbeat',
    handle(async req => {
      const { ctx, channel } = channelScope(req);
      const body = asRecord(req.body);
      const state = body.state === 'degraded' ? 'degraded' : 'online';
      const lease = await heartbeatChannel({
        ctx,
        channelId: channel.id,
        state,
        capabilities: body.capabilities ? asRecord(body.capabilities) : undefined,
        nativeSessionId: optionalString(body.nativeSessionId),
        adapterVersion: optionalString(body.adapterVersion)
      });
      // A control-plane supervisor stops on its own when its objective ends or its session has
      // delivered and gone idle (ADR 0092); the hook adapters ignore these fields.
      const bound = await getChannel({ ctx, channelId: channel.id });
      const lifecycle = await readChannelLifecycle({ ctx, channel: bound });
      const capture = asRecord(body.codexConversation);
      const credential = extractChannelCredential(req);
      let conversationCaptured = false;
      if (
        credential &&
        bound.session_id === capture.sessionId &&
        typeof capture.sessionId === 'string' &&
        typeof capture.threadId === 'string' &&
        typeof capture.deviceFingerprint === 'string'
      ) {
        try {
          await recordAttachedCodexConversation({
            db: ctx.db,
            channelCredential: credential,
            sessionId: capture.sessionId,
            threadId: capture.threadId,
            deviceFingerprint: capture.deviceFingerprint
          });
          conversationCaptured = true;
        } catch (error) {
          if (!(error instanceof ServiceError) || ![400, 404, 409].includes(error.status))
            throw error;
        }
      }
      return {
        ok: true,
        ...lease,
        ...lifecycle,
        ...(conversationCaptured ? { conversationCaptured: true } : {})
      };
    })
  );

  /**
   * Append one or more normalized events.
   *
   * Batched because a reconnecting control-plane sidecar replays a burst, and because a
   * per-event round trip on the hook path would cost more than the events are worth. The
   * response reports which producer ids were duplicates so a producer can distinguish "you
   * already had this" from "this was rejected".
   */
  router.post(
    '/events',
    handle(async req => {
      const { ctx, channel } = channelScope(req);
      const body = asRecord(req.body);
      const rawEvents = Array.isArray(body.events) ? body.events : [body];
      if (rawEvents.length === 0) return { accepted: [] };
      if (rawEvents.length > 100) {
        throw new ServiceError('At most 100 events per batch', 'event_batch_too_large', 413);
      }
      const accepted = [];
      for (const raw of rawEvents) {
        const event = asRecord(raw);
        accepted.push(
          await appendSessionEvent({
            ctx,
            channel,
            event: {
              producerEventId: String(event.eventId ?? ''),
              producerSequence:
                typeof event.producerSequence === 'number' ? event.producerSequence : null,
              occurredAt: optionalString(event.occurredAt),
              kind: String(event.kind ?? ''),
              severity: optionalString(event.severity),
              actionability: optionalString(event.actionability),
              nativeEvent: optionalString(event.nativeEvent),
              nativeTurnId: optionalString(event.nativeTurnId),
              nativeCallId: optionalString(event.nativeCallId),
              subagentId: optionalString(event.subagentId),
              correlationId: optionalString(event.correlationId),
              origin: optionalString(event.origin),
              summary: optionalString(event.summary),
              payload: event.payload ? asRecord(event.payload) : null
            }
          })
        );
      }
      return { accepted };
    })
  );

  router.post(
    '/requests',
    handle(async req => {
      const { ctx, channel } = channelScope(req);
      const body = asRecord(req.body);
      const kind = String(body.kind ?? 'question');
      if (!isAllowedValue(kind, AGENT_REQUEST_KINDS)) {
        throw new ServiceError('Unknown request kind', 'invalid_request', 400);
      }
      const request = await createRequest({
        ctx,
        channel,
        kind,
        summary: String(body.summary ?? ''),
        details: body.details ? asRecord(body.details) : {},
        options: Array.isArray(body.options)
          ? (body.options as { optionId: string; label: string; kind: string }[])
          : [],
        allowsFreeText: body.allowsFreeText === true,
        nativeRequestId: optionalString(body.nativeRequestId),
        nativeCallId: optionalString(body.nativeCallId),
        windowExpiresAt: optionalString(body.windowExpiresAt),
        windowBasis: optionalString(body.windowBasis)
      });
      const created: CreatedAgentRequestDto = {
        requestId: request.id,
        status: request.status,
        revision: request.revision,
        windowExpiresAt: request.window_expires_at
      };
      return created;
    })
  );

  router.get(
    '/requests/:id',
    handle(async req => {
      const { request } = await channelOwnedRequest(req, req.params.id);
      return requestDto(request);
    })
  );

  /**
   * Acquire or renew the waiter lease while blocking on a decision.
   *
   * The adapter renews on every long-poll turn. If it stops — because it was interrupted,
   * killed, or lost the network — the lease lapses and the server releases the request to the
   * terminal on its own. That is the whole safety property: the code that guarantees a released
   * decision is not the code that can be killed.
   */
  router.post(
    '/requests/:id/lease',
    handle(async req => {
      const { ctx, request } = await channelOwnedRequest(req, req.params.id);
      const body = asRecord(req.body);
      const lease = await acquireWaiterLease({
        ctx,
        requestId: request.id,
        ...(optionalString(body.leaseId) ? { leaseId: optionalString(body.leaseId) as string } : {})
      });
      return {
        leaseId: lease.leaseId,
        leaseExpiresAt: lease.leaseExpiresAt,
        status: lease.request.status,
        revision: lease.request.revision,
        resolution: lease.request.resolution_json
          ? (JSON.parse(lease.request.resolution_json) as JsonValue)
          : null
      };
    })
  );

  router.post(
    '/requests/:id/release',
    handle(async req => {
      const { ctx, request } = await channelOwnedRequest(req, req.params.id);
      const body = asRecord(req.body);
      const reason = String(body.reason ?? 'timeout');
      const result = await releaseRequestToTerminal({
        ctx,
        requestId: request.id,
        reason: isAllowedValue(reason, ADAPTER_RELEASE_REASONS) ? reason : 'timeout'
      });
      // A failed release means a human resolved first. The adapter re-reads and emits their
      // decision instead — never a contradictory one.
      const released: ReleasedAgentRequestDto = {
        released: result.released,
        status: result.request.status,
        resolution: result.request.resolution_json
          ? (JSON.parse(result.request.resolution_json) as JsonValue)
          : null
      };
      return released;
    })
  );

  router.post(
    '/requests/:id/application',
    handle(async req => {
      const { ctx, request } = await channelOwnedRequest(req, req.params.id);
      const body = asRecord(req.body);
      const state = String(body.applicationState ?? 'unknown');
      await recordRequestApplication({
        ctx,
        requestId: request.id,
        applicationState: isAllowedValue(state, APPLICATION_STATES) ? state : 'unknown'
      });
      return { ok: true };
    })
  );

  router.post(
    '/requests/:id/resolved-elsewhere',
    handle(async req => {
      const { ctx, request } = await channelOwnedRequest(req, req.params.id);
      const result = await markRequestResolvedElsewhere({ ctx, requestId: request.id });
      return {
        changed: result.changed,
        status: result.request.status,
        releasedReason: result.request.released_reason
      };
    })
  );

  router.post(
    '/inputs/claim',
    handle(async req => {
      const { ctx, channel } = channelScope(req);
      const leased = await leaseNextInput({ ctx, channelId: channel.id });
      const none: ClaimedAgentSessionInputDto = { input: null };
      if (!leased) return none;
      const leaseExpiresAt = leased.input.lease_expires_at;
      // leaseNextInput writes the lease and re-reads the row, so this is always set.
      if (leaseExpiresAt === null) {
        throw new ServiceError('Leased input has no lease expiry', 'internal_error', 500);
      }
      const claimed: ClaimedAgentSessionInputDto = {
        input: {
          id: leased.input.id,
          kind: leased.input.kind,
          body: leased.input.body,
          leaseId: leased.leaseId,
          leaseExpiresAt
        }
      };
      return claimed;
    })
  );

  router.post(
    '/inputs/:id/emitted',
    handle(async req => {
      const { ctx, input } = await channelOwnedInput(req, req.params.id);
      const body = asRecord(req.body);
      const leaseId = optionalString(body.leaseId);
      if (!leaseId) throw new ServiceError('leaseId is required', 'invalid_input', 400);
      const deliveryOutcome = optionalString(body.deliveryOutcome);
      return await markInputEmitted({
        ctx,
        inputId: input.id,
        leaseId,
        deliveryOutcome:
          deliveryOutcome && isAllowedValue(deliveryOutcome, DELIVERY_OUTCOMES)
            ? deliveryOutcome
            : null
      });
    })
  );

  router.post(
    '/inputs/:id/acknowledged',
    handle(async req => {
      const { ctx, input } = await channelOwnedInput(req, req.params.id);
      return await markInputAcknowledged({ ctx, inputId: input.id });
    })
  );

  router.post(
    '/inputs/:id/failed',
    handle(async req => {
      const { ctx, input } = await channelOwnedInput(req, req.params.id);
      const body = asRecord(req.body);
      return await markInputFailed({
        ctx,
        inputId: input.id,
        errorCode: optionalString(body.errorCode) ?? 'adapter_error'
      });
    })
  );

  /**
   * Clean process exit.
   *
   * Ending revokes the credential in the same transaction and releases every open request, so
   * a terminated session cannot leave a card answerable. The lease sweep covers the case where
   * this never arrives.
   */
  router.post(
    '/end',
    handle(async req => {
      const { ctx, channel } = channelScope(req);
      const body = asRecord(req.body);
      await endChannel({
        ctx,
        channelId: channel.id,
        reason: optionalString(body.reason) ?? 'session_ended',
        exitCode: typeof body.exitCode === 'number' ? body.exitCode : null
      });
      return { ok: true };
    })
  );

  return router;
}
