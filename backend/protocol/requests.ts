import { PERMISSIONS } from '@overlord/auth';

import { answerAgentRequestAsPerson } from '../agent-request-routes.ts';
import { ApiError } from '../errors.ts';

import { integerFlag, strFlag, type SubcommandTable } from './flags.ts';

// ---- Answering a question or choice as a person (ADR 0131) -----------------
//
// `answer-request` is the protocol (and MCP `overlord_answer_request`) form of
// `POST /api/agent-requests/:id/resolve`: the same function, so authorization
// (session:attach in the request's workspace), the revision compare-and-set and
// answer delivery are identical. It records the caller's own answer; an agent
// never answers its own request through it.

export const requestSubcommands: SubcommandTable = {
  'answer-request': {
    permission: PERMISSIONS.SESSION_ATTACH,
    projectAutomation: 'denied',
    // The request names its own workspace; the shared resolve path authorizes there.
    dispatchGate: 'handler',
    handler: (_ctx, body) => {
      const requestId = strFlag(body, '--request-id')?.trim();
      if (!requestId) {
        throw new ApiError(400, 'answer-request requires --request-id', undefined, 'invalid_input');
      }
      const expectedRevision = integerFlag(body, '--expected-revision', { min: 0 });
      if (expectedRevision === undefined) {
        throw new ApiError(
          400,
          'answer-request requires --expected-revision (the revision you read)',
          undefined,
          'invalid_input'
        );
      }
      const optionId = strFlag(body, '--option-id')?.trim() ?? '';
      const text = strFlag(body, '--text')?.trim() ?? '';
      if (!optionId && !text) {
        throw new ApiError(
          400,
          'answer-request requires --option-id or --text',
          undefined,
          'invalid_resolution'
        );
      }
      return answerAgentRequestAsPerson(requestId, {
        expectedRevision,
        resolution: { ...(optionId ? { optionId } : {}), ...(text ? { text } : {}) }
      });
    }
  }
};
