import { PERMISSIONS } from '@overlord/auth';

import { LIST_ITEMS_DEFAULT_LIMIT, listOpenItems } from '../../packages/core/service/open-items.ts';
import { ApiError } from '../errors.ts';
import {
  parseResolveItemsEntries,
  resolveMissionItemsAsPerson
} from '../mission-item-resolutions.ts';

import { readProtocolAddress } from './addressing.ts';
import { integerFlag, parseJsonArrayInput, strFlag, type SubcommandTable } from './flags.ts';

// ---- Session-less mission item triage -------------------------------------
//
// `list-items` and `resolve-items` let a caller that is not attached to an
// objective — a periodic triage routine, a person at the CLI — read the live
// risks, human actions and suggestions recorded on missions and decide them.
// The session-bound `mission-items`, `project-items` and `close-items` in
// ./session.ts stay the agent-provenance path for work done inside a mission.

export const itemSubcommands: SubcommandTable = {
  'list-items': {
    // Dispatch checks mission:read in the workspace the project or mission
    // resolves to; the resolvers narrow a token to its projects.
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) => {
      const { missionRef, projectRef } = readProtocolAddress(body);
      return listOpenItems({
        ctx,
        missionRef,
        projectRef,
        kinds: strFlag(body, '--kind')?.split(','),
        query: strFlag(body, '--query') ?? null,
        limit: integerFlag(body, '--limit', { fallback: LIST_ITEMS_DEFAULT_LIMIT })!,
        offset: integerFlag(body, '--offset', { fallback: 0 })!
      });
    }
  },
  'resolve-items': {
    // Entries may span workspaces; each is authorized on its own mission.
    permission: PERMISSIONS.MISSION_UPDATE,
    projectAutomation: 'denied',
    dispatchGate: 'handler',
    handler: async (_ctx, body) => {
      const raw = parseJsonArrayInput<unknown>(
        body,
        '--close-items-json',
        '--close-items-file',
        'closeItems'
      );
      if (raw === undefined) {
        throw new ApiError(
          400,
          'resolve-items requires --close-items-json or --close-items-file',
          undefined,
          'invalid_input'
        );
      }
      return resolveMissionItemsAsPerson(parseResolveItemsEntries(raw));
    }
  }
};
