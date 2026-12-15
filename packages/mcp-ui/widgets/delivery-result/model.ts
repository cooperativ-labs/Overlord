import { isRecord } from '../../src/is-record.ts';

/**
 * The delivery result of `overlord_deliver_session` and `overlord_record_work`, reduced to
 * what a person wants to read: that it landed, what happened to the mission summary, and the
 * identifiers kept for support. Reading is defensive: every field is optional, because a
 * replayed or older result may lack any of them.
 */

export type SummaryTone = 'ok' | 'pending' | 'warning';

export type DeliverySummaryView = {
  tone: SummaryTone;
  headline: string;
  detail: string | null;
  closedItems: number;
  warnings: string[];
};

export type DeliveryView = {
  replayed: boolean;
  summary: DeliverySummaryView | null;
  report: { sealed: boolean; revision: number | null; entries: number } | null;
  changedFiles: string[];
  ids: Array<{ label: string; value: string }>;
  /** Written for the agent, not the person; the widget keeps it behind a disclosure. */
  instruction: string | null;
};

const WITHHELD_DETAIL: Record<string, string> = {
  absent: 'No mission summary was sent with this delivery.',
  stale_content: 'The mission changed after the baseline was read, so the new text was held back.'
};

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function summaryView(raw: unknown): DeliverySummaryView | null {
  if (!isRecord(raw)) return null;
  const publication = isRecord(raw.publication) ? raw.publication : null;
  const warnings = strings(raw.warnings);
  const closedItems = count(raw.closedItemIds);
  const written = raw.narrativeWritten === true;
  const withheld = text(publication?.withheldReason);
  if (written) {
    return {
      tone: warnings.length > 0 ? 'warning' : 'ok',
      headline: 'Mission summary updated',
      detail: null,
      closedItems,
      warnings
    };
  }
  const outstanding = publication?.available === true;
  return {
    tone: outstanding || warnings.length > 0 ? 'warning' : 'pending',
    headline: outstanding ? 'Mission summary not yet published' : 'Mission summary unchanged',
    detail: withheld ? (WITHHELD_DETAIL[withheld] ?? `Held back: ${withheld}.`) : null,
    closedItems,
    warnings
  };
}

function changedFiles(data: Record<string, unknown>): string[] {
  const raw = data.changedFiles ?? data.fileChanges ?? data.files;
  if (!Array.isArray(raw)) return [];
  return raw
    .map(entry => (typeof entry === 'string' ? entry : isRecord(entry) ? text(entry.path) : null))
    .filter((path): path is string => path !== null);
}

export function deliveryView(data: unknown): DeliveryView | null {
  if (!isRecord(data)) return null;
  const ids = (
    [
      ['Delivery', data.deliveryId],
      ['Operation', data.operationId],
      ['Event', data.eventId]
    ] as const
  ).flatMap(([label, value]) => {
    const id = text(value);
    return id ? [{ label, value: id }] : [];
  });
  const draft = isRecord(data.reportDraft) ? data.reportDraft : null;
  return {
    replayed: data.replayed === true,
    summary: summaryView(data.missionSummary),
    report: draft
      ? {
          sealed: draft.sealed === true,
          revision: typeof draft.revision === 'number' ? draft.revision : null,
          entries: Array.isArray(draft.refs) ? draft.refs.length : 0
        }
      : null,
    changedFiles: changedFiles(data),
    ids,
    instruction: text(data.instruction)
  };
}
