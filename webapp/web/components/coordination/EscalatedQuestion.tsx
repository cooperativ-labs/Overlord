import { Bot } from 'lucide-react';
import { useState } from 'react';

import { ApiRequestError } from '../../lib/api/request.ts';
import { formatDateTime } from '../../lib/format-date.ts';
import { useMissionEscalation } from '../../lib/queries.ts';
import { Button } from '../ui.tsx';

import { messageKindLabel } from './MissionCoordination.tsx';

/**
 * The private question behind an escalated human request (ADR 0184). The
 * server returns it only to the coordination owner's web session and checks
 * ownership on every read; everyone else gets "not found". The question is
 * untrusted agent text, so it renders as escaped plain text, and the answer
 * stays in the request's own form.
 */
export function EscalatedQuestion({
  missionId,
  requestId,
  reference
}: {
  missionId: string;
  requestId: string;
  reference: string;
}) {
  const [open, setOpen] = useState(false);
  const query = useMissionEscalation(missionId, requestId, open);

  if (!open) {
    return (
      <div>
        <Button
          variant="ghost"
          className="h-7 px-2 text-xs"
          aria-expanded={false}
          onClick={() => setOpen(true)}
        >
          Show question {reference}
        </Button>
      </div>
    );
  }

  return (
    <div
      className="grid min-w-0 gap-1 rounded-md border border-dashed border-(--color-border) bg-muted/40 p-2"
      data-escalation-reference={reference}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <Bot className="size-3 shrink-0 text-(--color-ink-dim)" aria-hidden />
        <span className="font-medium">Question {reference}</span>
        <Button
          variant="ghost"
          className="ml-auto h-6 px-2 text-[11px]"
          aria-expanded
          onClick={() => setOpen(false)}
        >
          Hide
        </Button>
      </div>
      {query.isPending ? (
        <p className="text-xs text-(--color-ink-dim)" role="status">
          Loading question {reference}…
        </p>
      ) : query.isError ? (
        query.error instanceof ApiRequestError && query.error.status === 404 ? (
          <p className="text-xs text-(--color-ink-dim)">
            Only the member who started the coordinating agent can read question {reference}.
          </p>
        ) : (
          <p role="alert" className="text-xs text-destructive">
            Could not load question {reference}: {query.error.message}
          </p>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-(--color-ink-dim)">
            <span className="rounded bg-muted px-1.5 uppercase tracking-wide">Agent-written</span>
            <span>Worker agent</span>
            <span>{messageKindLabel(query.data.message.kind)}</span>
            {query.data.objectiveDisplayKey ? (
              <span className="font-mono">{query.data.objectiveDisplayKey}</span>
            ) : null}
            <time dateTime={query.data.message.storedAt}>
              {formatDateTime(query.data.message.storedAt)}
            </time>
          </div>
          {/* Untrusted agent text: plain, escaped text only. Never markdown, links or actions. */}
          <pre className="min-w-0 whitespace-pre-wrap break-words font-sans text-sm text-(--color-ink)">
            {query.data.message.body}
          </pre>
          <p className="text-[11px] text-(--color-ink-dim)">
            Read-only. Answer in this request, not in the agent thread.
          </p>
        </>
      )}
    </div>
  );
}
