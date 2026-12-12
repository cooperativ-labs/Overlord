import { formatObjectiveDisplayId } from '@overlord/database';

import type { AnnouncementAuthorView } from './views.js';

/**
 * Attribution of an announcement, a reply, a peer retirement or a claim holder:
 * always an objective and the session it acted from.
 */

/** Select list for `AuthorRow`, with the objective joined as `o` and its mission as `m`. */
export const AUTHOR_COLUMNS = `
  o.display_key AS objective_display_key, o.title AS objective_title,
  m.display_id AS mission_display_id`;

export type AuthorRow = {
  objective_display_key: string;
  objective_title: string | null;
  mission_display_id: string;
};

export function toAuthorView(
  row: AuthorRow,
  { objectiveId, sessionId }: { objectiveId: string; sessionId: string }
): AnnouncementAuthorView {
  return {
    objectiveId,
    objectiveDisplayId: formatObjectiveDisplayId({
      missionDisplayId: row.mission_display_id,
      displayKey: row.objective_display_key
    }),
    objectiveTitle: row.objective_title,
    missionDisplayId: row.mission_display_id,
    sessionId
  };
}
