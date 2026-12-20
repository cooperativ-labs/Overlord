import { asRecordOrNull } from '../../records.js';

import type { HistoryRpc } from './history.js';

// Bound requests per turn. Full history and live completion remain available independently.
const PAGE_LIMIT = 16;
const MAX_PAGES = 8;

/** Resolve file-edit hints to original items, which carry the edit kind and outcome. */
export async function recoverTurnFileChanges({
  rpc,
  threadId,
  turnId,
  recover,
  shouldStop
}: {
  rpc: HistoryRpc;
  threadId: string;
  turnId: string;
  recover: (item: Record<string, unknown>) => void;
  shouldStop: () => boolean;
}): Promise<void> {
  const seenItems = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES && !shouldStop(); page += 1) {
    const metadata: { data?: unknown; nextCursor?: unknown } | null = await rpc.request(
      'thread/metadata/list',
      { threadId, turnId, cursor, limit: PAGE_LIMIT }
    );
    const itemIds = new Set<string>();
    for (const raw of Array.isArray(metadata?.data) ? metadata.data.slice(0, PAGE_LIMIT) : []) {
      const entry = asRecordOrNull(raw);
      const itemId = entry?.sourceItemId;
      if (
        entry?.turnId === turnId &&
        asRecordOrNull(entry.record)?.type === 'fileEdits' &&
        typeof itemId === 'string' &&
        itemId &&
        !seenItems.has(itemId)
      ) {
        seenItems.add(itemId);
        itemIds.add(itemId);
      }
    }

    if (itemIds.size && !shouldStop()) {
      const response: { data?: unknown } | null = await rpc.request('thread/items/read', {
        threadId,
        turnId,
        itemIds: [...itemIds]
      });
      for (const raw of Array.isArray(response?.data) ? response.data : []) {
        if (shouldStop()) return;
        const entry = asRecordOrNull(raw);
        const item = asRecordOrNull(entry?.item);
        if (
          entry?.turnId === turnId &&
          item?.type === 'fileChange' &&
          item.status === 'completed' &&
          typeof item.id === 'string' &&
          itemIds.delete(item.id)
        ) {
          recover(item);
        }
      }
    }
    cursor = typeof metadata?.nextCursor === 'string' ? metadata.nextCursor : null;
    if (!cursor || seenCursors.has(cursor)) return;
    seenCursors.add(cursor);
  }
}
