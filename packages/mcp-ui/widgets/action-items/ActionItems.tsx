import {
  ACTION_ITEM_REASON_MAX_LENGTH,
  type ActionItem,
  actionItemKindLabel,
  actionItemProvenance,
  type ActionItemsFilter,
  type ActionItemsView,
  isActionItemQuestion
} from '@overlord/contract/mcp-render';
import { cn } from '@overlord/presentation/cn';
import { Check, ChevronDown, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ANSWER_REQUEST_TOOL,
  answerRefusalText,
  investigateMessage,
  mergeWithOutcomes,
  RENDER_ACTION_ITEMS_TOOL,
  rereadArgs,
  resolutionReason,
  RESOLVE_ITEMS_TOOL,
  resolveOutcome,
  type ResolveStatus,
  RESTORE_ITEMS_TOOL,
  restoreOutcome,
  type RowOutcome,
  scopeText,
  selectionContext,
  selectionMessage
} from '../../src/action-items/model.ts';
import {
  useCallServerTool,
  useSendMessage,
  useToolResult,
  useUpdateModelContext
} from '../../src/bridge/host-bridge.tsx';
import type { WidgetError } from '../../src/bridge/result.ts';
import { FullscreenControl } from '../../src/components/FullscreenControl.tsx';
import {
  EmptyState,
  LoadingSkeleton,
  ReadOnlyNotice,
  StatusBanner,
  WidgetErrorView
} from '../../src/components/states.tsx';
import { OpenInOverlord, useClockLabel } from '../../src/missions/MissionCardView.tsx';
import { useNow } from '../../src/missions/use-now.ts';

/**
 * `ui://overlord/action-items.html` (board 3): only what a person has to do. Ticking a row
 * shares it with the chat and never resolves anything. Resolving is explicit: Mark done or
 * Dismiss opens an in-place confirmation, then `overlord_resolve_items`; every write is
 * followed by a re-read, and the row shows what the server answered for it.
 */

const KIND_TONE = {
  blocking: 'bg-red-500/14 text-red-800 dark:bg-red-500/20 dark:text-red-300',
  question: 'bg-amber-500/18 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300',
  action: 'bg-sky-500/14 text-sky-800 dark:text-sky-300',
  muted: 'bg-muted text-muted-foreground'
} as const;

const FILTER_LABEL: Record<ActionItemsFilter, string> = {
  all: 'All',
  blocking: 'Blocking',
  questions: 'Questions'
};

function kindTone(item: ActionItem, outcome: RowOutcome | undefined): string {
  if (outcome && outcome.kind !== 'restored' && outcome.kind !== 'answer_refused') {
    return KIND_TONE.muted;
  }
  if (item.kind === 'human_action') return item.blocking ? KIND_TONE.blocking : KIND_TONE.action;
  return KIND_TONE.question;
}

function kindText(item: ActionItem, outcome: RowOutcome | undefined): string {
  if (!outcome) return actionItemKindLabel(item);
  switch (outcome.kind) {
    case 'closed':
      return outcome.status === 'done' ? 'Done' : 'Dismissed';
    case 'skipped':
      return outcome.problem === 'superseded' ? 'Stale' : 'Unchanged';
    case 'answered':
      return 'Answered';
    case 'answer_lost':
      return 'Answered elsewhere';
    default:
      return actionItemKindLabel(item);
  }
}

/** A row that has left the open list (closed, stale, answered) is drawn faded. */
function isSettled(outcome: RowOutcome | undefined): boolean {
  return (
    outcome !== undefined &&
    (outcome.kind === 'closed' ||
      outcome.kind === 'skipped' ||
      outcome.kind === 'answered' ||
      outcome.kind === 'answer_lost')
  );
}

export function ActionItems() {
  const result = useToolResult<ActionItemsView>();
  const server = useCallServerTool();
  const context = useUpdateModelContext();
  const message = useSendMessage();
  const clock = useClockLabel();
  const now = useNow();

  const [view, setView] = useState<ActionItemsView | null>(null);
  const [rows, setRows] = useState<ActionItem[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, RowOutcome>>({});
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<WidgetError | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState(() => new Date());
  const [askState, setAskState] = useState<'idle' | 'sent' | 'failed'>('idle');

  // Latest values for callbacks that run after an await.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const outcomesRef = useRef(outcomes);
  outcomesRef.current = outcomes;

  useEffect(() => {
    if (result.status !== 'ready') return;
    const content = result.structuredContent;
    if (content?.kind !== 'human_action_items') return;
    setView(content);
    setRows(content.items);
    setUpdatedAt(new Date());
  }, [result]);

  const load = useCallback(
    async (args: Record<string, unknown>, mode: 'replace' | 'append' | 'reread') => {
      setLoading(true);
      const outcome = await server.call<ActionItemsView>(RENDER_ACTION_ITEMS_TOOL, args);
      setLoading(false);
      if (!outcome.ok || outcome.structuredContent?.kind !== 'human_action_items') {
        setLoadError(
          outcome.ok
            ? {
                kind: 'failed',
                message: outcome.text || 'Nothing came back.',
                code: null,
                details: null
              }
            : outcome.error
        );
        return false;
      }
      const next = outcome.structuredContent;
      setLoadError(null);
      setView(next);
      setUpdatedAt(new Date());
      if (mode === 'append') {
        setRows(current => {
          const seen = new Set(current.map(item => item.id));
          return [...current, ...next.items.filter(item => !seen.has(item.id))];
        });
      } else if (mode === 'reread') {
        setRows(mergeWithOutcomes(next.items, rowsRef.current, outcomesRef.current));
      } else {
        setRows(next.items);
        setOutcomes({});
      }
      return true;
    },
    [server]
  );

  /** After a write: the server's rows, with the rows just acted on kept in place. */
  const reread = useCallback(async () => {
    if (!view) return;
    const openRows = rowsRef.current.filter(item => !isSettled(outcomesRef.current[item.id]));
    await load(rereadArgs(view, openRows.length), 'reread');
  }, [load, view]);

  /** Refresh: exactly what the server holds now; settled rows clear. */
  const refresh = useCallback(async () => {
    if (!view) return;
    await load(rereadArgs(view, rowsRef.current.length), 'replace');
  }, [load, view]);

  // ---- selection: shares with the chat, never resolves ----------------------

  const selectedItems = useMemo(() => rows.filter(item => selected[item.id]), [rows, selected]);
  const sharedOnce = useRef(false);
  useEffect(() => {
    if (!context.supported) return;
    if (selectedItems.length === 0 && !sharedOnce.current) return;
    sharedOnce.current = true;
    void context.update(selectionContext(selectedItems));
  }, [context, selectedItems]);

  const toggleSelected = (id: string) => {
    setAskState('idle');
    setSelected(current => ({ ...current, [id]: !current[id] }));
  };

  const askAboutSelection = async () => {
    const sent = await message.send(selectionMessage(selectedItems));
    setAskState(sent.ok ? 'sent' : 'failed');
  };

  // ---- writes ---------------------------------------------------------------

  const setOutcome = (id: string, outcome: RowOutcome | null) =>
    setOutcomes(current => {
      const next = { ...current };
      if (outcome) next[id] = outcome;
      else delete next[id];
      outcomesRef.current = next;
      return next;
    });

  const resolve = async (item: ActionItem, status: ResolveStatus, reason: string) => {
    setBusy(item.id);
    const outcome = await server.call(RESOLVE_ITEMS_TOOL, {
      closeItems: [{ id: item.id, status, reason: resolutionReason(status, reason) }]
    });
    if (outcome.ok) {
      setOutcome(
        item.id,
        resolveOutcome(outcome.structuredContent ?? parseJson(outcome.text), item.id)
      );
    } else {
      setBanner(outcome.error.message || 'The change was not saved.');
    }
    await reread();
    setBusy(null);
  };

  const undo = async (item: ActionItem) => {
    setBusy(item.id);
    const outcome = await server.call(RESTORE_ITEMS_TOOL, { itemIds: [item.id] });
    if (outcome.ok) {
      const restored = restoreOutcome(
        outcome.structuredContent ?? parseJson(outcome.text),
        item.id
      );
      setOutcome(item.id, restored.kind === 'restored' ? null : restored);
    } else {
      setBanner(outcome.error.message || 'Undo was not saved.');
    }
    await reread();
    setBusy(null);
  };

  const answer = async (item: ActionItem, choice: { optionId?: string; text?: string }) => {
    setBusy(item.id);
    const outcome = await server.call<{ resolved?: boolean }>(ANSWER_REQUEST_TOOL, {
      requestId: item.id,
      expectedRevision: item.revision,
      ...choice
    });
    if (outcome.ok) {
      const body = outcome.structuredContent ?? parseJson(outcome.text);
      const resolved = isObject(body) && body.resolved === true;
      const label =
        choice.text ??
        item.options?.find(option => option.optionId === choice.optionId)?.label ??
        choice.optionId ??
        '';
      setOutcome(
        item.id,
        resolved
          ? { kind: 'answered', answer: label }
          : {
              kind: 'answer_lost',
              message: 'Someone else answered first, or the agent withdrew the question.'
            }
      );
    } else {
      setOutcome(item.id, {
        kind: 'answer_refused',
        code: outcome.error.code,
        message: answerRefusalText(outcome.error.code, outcome.error.message)
      });
    }
    await reread();
    setBusy(null);
  };

  // ---- render -----------------------------------------------------------------

  if (result.status === 'waiting') return <LoadingSkeleton label="Loading action items" rows={3} />;
  if (result.status === 'cancelled') {
    return (
      <EmptyState title="Cancelled" description="The request was cancelled before it finished." />
    );
  }
  if (result.status === 'bridge_failed' || result.status === 'error') {
    return <WidgetErrorView error={result.error} title="Couldn't load what needs you" />;
  }
  if (!view) {
    return (
      <EmptyState
        title="Which project?"
        description={
          result.text ? <span className="whitespace-pre-wrap">{result.text}</span> : null
        }
      />
    );
  }

  const scope = scopeText(view);
  const openCount = view.counts.all;
  const remaining = view.nextOffset !== null ? view.total - view.nextOffset : 0;

  return (
    <section aria-label="Action items for you" className="flex flex-col gap-2 p-2">
      <div className="overflow-hidden rounded-[10px] border border-border bg-card">
        <header className="flex flex-wrap items-center gap-x-2.5 gap-y-2 px-3 py-2.5">
          <h1 className="m-0 font-display text-[15px] font-semibold">For you</h1>
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">
            {openCount} open · {scope}
          </span>
          <div role="group" aria-label="Filter" className="flex flex-wrap gap-1.5">
            {(['all', 'blocking', 'questions'] as const).map(filter => {
              const active = view.filter === filter;
              const count = view.counts[filter];
              return (
                <button
                  key={filter}
                  type="button"
                  aria-pressed={active}
                  disabled={loading || !server.supported}
                  onClick={() => {
                    if (active) return;
                    setSelected({});
                    void load({ ...rereadArgs({ ...view, filter }, 25) }, 'replace');
                  }}
                  className={cn(
                    'inline-flex min-h-7 items-center rounded-full px-2.5 text-[11px] font-semibold tabular-nums',
                    active
                      ? 'bg-foreground text-background'
                      : 'border border-border text-foreground hover:bg-muted',
                    !server.supported && !active && 'opacity-60'
                  )}
                >
                  {FILTER_LABEL[filter]} {count}
                </button>
              );
            })}
          </div>
          {server.supported ? (
            <button
              type="button"
              className="inline-flex min-h-7 items-center gap-1 rounded-md px-1 text-[11px] text-muted-foreground hover:text-foreground"
              disabled={loading}
              onClick={() => void refresh()}
              aria-label="Refresh action items"
            >
              <RefreshCw
                aria-hidden="true"
                className={cn('size-3.5', loading && 'motion-safe:animate-spin')}
              />
              {clock(updatedAt)}
            </button>
          ) : null}
          <FullscreenControl />
        </header>

        {!server.supported ? (
          <ReadOnlyNotice>
            This app cannot change Overlord from the widget, so actions are shown as text. Ask in
            the chat to resolve or answer an item.
          </ReadOnlyNotice>
        ) : null}
        {!view.requestsIncluded ? (
          <StatusBanner tone="warning">
            Agent questions are not shown for a workspace where you cannot read requests.
          </StatusBanner>
        ) : null}
        {banner ? (
          <StatusBanner tone="danger">
            {banner}{' '}
            <button type="button" className="underline" onClick={() => setBanner(null)}>
              Dismiss
            </button>
          </StatusBanner>
        ) : null}
        {loadError ? (
          <WidgetErrorView
            error={loadError}
            title="Couldn't refresh"
            onRetry={() => void refresh()}
            retrying={loading}
          />
        ) : null}

        {rows.length === 0 ? (
          <div className="border-t border-border">
            {openCount === 0 ? (
              <EmptyState
                title="No open actions"
                description={`Nothing needs you in ${scope} right now.`}
              />
            ) : (
              <EmptyState
                title={`No ${FILTER_LABEL[view.filter].toLowerCase()} items`}
                description={`${openCount} other open item${openCount === 1 ? '' : 's'} in ${scope}. Choose All to see them.`}
              />
            )}
          </div>
        ) : (
          <ul className="m-0 list-none p-0">
            {rows.map(item => (
              <ActionRow
                key={item.id}
                item={item}
                now={now}
                outcome={outcomes[item.id]}
                selected={selected[item.id] === true}
                expanded={open === item.id}
                busy={busy === item.id}
                canWrite={server.supported}
                canMessage={message.supported}
                onToggleSelected={() => toggleSelected(item.id)}
                onToggleOpen={() => setOpen(current => (current === item.id ? null : item.id))}
                onResolve={(status, reason) => void resolve(item, status, reason)}
                onUndo={() => void undo(item)}
                onAnswer={choice => void answer(item, choice)}
                onInvestigate={() => void message.send(investigateMessage(item))}
              />
            ))}
          </ul>
        )}

        {remaining > 0 ? (
          <div className="border-t border-border p-2">
            {server.supported ? (
              <button
                type="button"
                className="ov-button min-h-11 w-full justify-center"
                disabled={loading}
                onClick={() =>
                  void load(
                    { ...rereadArgs(view, 25), offset: view.nextOffset, limit: 25 },
                    'append'
                  )
                }
              >
                {loading ? 'Loading…' : `Show ${Math.min(25, remaining)} more of ${remaining}`}
              </button>
            ) : (
              <p className="m-0 px-1 text-[11px] text-muted-foreground">
                {remaining} more not shown. Ask in the chat to see the rest.
              </p>
            )}
          </div>
        ) : null}

        {selectedItems.length > 0 ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-sky-500/14 px-3 py-2.5">
            <span className="min-w-0 flex-[1_1_12rem] text-[13px]">
              <b>{selectedItems.length} selected</b> ·{' '}
              {context.supported
                ? 'shared with the chat as context'
                : 'not yet shared with the chat'}
              {askState === 'sent' ? ' · sent' : null}
              {askState === 'failed' ? ' · the app did not send it' : null}
            </span>
            {message.supported ? (
              <button
                type="button"
                className="ov-button ov-button-primary"
                onClick={() => void askAboutSelection()}
              >
                Ask agent about these
              </button>
            ) : null}
            <button type="button" className="ov-button" onClick={() => setSelected({})}>
              Clear
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Write tools answer JSON as text; structured content when the host forwards it. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type Confirming = { status: ResolveStatus } | null;

function ActionRow({
  item,
  now,
  outcome,
  selected,
  expanded,
  busy,
  canWrite,
  canMessage,
  onToggleSelected,
  onToggleOpen,
  onResolve,
  onUndo,
  onAnswer,
  onInvestigate
}: {
  item: ActionItem;
  now: Date;
  outcome: RowOutcome | undefined;
  selected: boolean;
  expanded: boolean;
  busy: boolean;
  canWrite: boolean;
  canMessage: boolean;
  onToggleSelected: () => void;
  onToggleOpen: () => void;
  onResolve: (status: ResolveStatus, reason: string) => void;
  onUndo: () => void;
  onAnswer: (choice: { optionId?: string; text?: string }) => void;
  onInvestigate: () => void;
}) {
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const settled = isSettled(outcome);
  const question = isActionItemQuestion(item);
  const detailId = `detail-${item.id}`;
  const reasonId = `reason-${item.id}`;

  useEffect(() => {
    if (!expanded) setConfirming(null);
  }, [expanded]);

  return (
    <li className={cn('border-t border-border', settled && 'opacity-70')}>
      <div className="flex items-start gap-2 px-3 py-1.5">
        <label className="flex min-h-11 w-7 shrink-0 items-center justify-center">
          <input
            type="checkbox"
            className="size-4 accent-sky-500"
            checked={selected}
            onChange={onToggleSelected}
            aria-label={`Share with chat: ${item.text}`}
          />
        </label>
        <button
          type="button"
          onClick={onToggleOpen}
          aria-expanded={expanded}
          aria-controls={detailId}
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer flex-col justify-center gap-0.5 py-1 text-left"
        >
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className={cn(
                'inline-flex h-4 items-center rounded px-1.5 text-[10px] font-bold tracking-wide uppercase',
                kindTone(item, outcome)
              )}
            >
              {kindText(item, outcome)}
            </span>
            <span className="font-medium [overflow-wrap:anywhere]">{item.text}</span>
          </span>
          <span className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            {actionItemProvenance(item, now)}
          </span>
        </button>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'mt-4 size-3.5 shrink-0 text-muted-foreground transition-transform',
            expanded && 'rotate-180'
          )}
        />
      </div>

      {expanded ? (
        <div id={detailId} className="flex flex-col gap-2.5 pt-0.5 pr-3 pb-3.5 pl-12 text-[13px]">
          {item.reason ? (
            <div>
              <span className="text-muted-foreground">Why · </span>
              {item.reason}
            </div>
          ) : null}
          {item.command ? <CommandBox command={item.command} /> : null}
          {item.verify ? (
            <div>
              <span className="text-muted-foreground">Verify · </span>
              {item.verify}
            </div>
          ) : null}
          {item.link ? (
            <OpenInOverlord url={item.link} label="Open link" className="self-start" />
          ) : null}

          <OutcomeLine
            item={item}
            outcome={outcome}
            busy={busy}
            canWrite={canWrite}
            onUndo={onUndo}
          />

          {question && !settled ? (
            <AnswerPanel
              item={item}
              busy={busy}
              canWrite={canWrite}
              typed={typed}
              onTyped={setTyped}
              onAnswer={onAnswer}
            />
          ) : null}

          {!question && !settled && confirming ? (
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-background p-2.5">
              <label htmlFor={reasonId} className="font-medium">
                {confirming.status === 'done' ? 'Mark this as done?' : 'Dismiss this item?'}
              </label>
              <div className="flex flex-wrap gap-2">
                <input
                  id={reasonId}
                  type="text"
                  maxLength={ACTION_ITEM_REASON_MAX_LENGTH}
                  value={reason}
                  onChange={event => setReason(event.target.value)}
                  placeholder={`Reason, optional (${ACTION_ITEM_REASON_MAX_LENGTH} characters)`}
                  className="h-9 min-w-0 flex-[1_1_12rem] rounded-lg border border-border bg-transparent px-2.5"
                />
                <button
                  type="button"
                  className="ov-button ov-button-primary"
                  disabled={busy}
                  onClick={() => {
                    onResolve(confirming.status, reason);
                    setConfirming(null);
                    setReason('');
                  }}
                >
                  {busy ? 'Saving…' : confirming.status === 'done' ? 'Mark done' : 'Dismiss'}
                </button>
                <button type="button" className="ov-button" onClick={() => setConfirming(null)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : null}

          {!question && !settled && !confirming ? (
            <div className="flex flex-wrap gap-2">
              {canWrite ? (
                <>
                  <button
                    type="button"
                    className="ov-button ov-button-primary"
                    disabled={busy}
                    onClick={() => setConfirming({ status: 'done' })}
                  >
                    Mark done
                  </button>
                  <button
                    type="button"
                    className="ov-button"
                    disabled={busy}
                    onClick={() => setConfirming({ status: 'dismissed' })}
                  >
                    Dismiss
                  </button>
                </>
              ) : null}
              {canMessage ? (
                <button type="button" className="ov-button" onClick={onInvestigate}>
                  Ask agent to investigate
                </button>
              ) : null}
              <OpenInOverlord url={item.mission.url} label="Open mission" />
            </div>
          ) : null}

          {question ? (
            <OpenInOverlord url={item.mission.url} label="Open mission" className="self-start" />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function OutcomeLine({
  item,
  outcome,
  busy,
  canWrite,
  onUndo
}: {
  item: ActionItem;
  outcome: RowOutcome | undefined;
  busy: boolean;
  canWrite: boolean;
  onUndo: () => void;
}) {
  if (!outcome) return null;
  switch (outcome.kind) {
    case 'closed':
      return (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2.5 font-medium text-emerald-700 dark:text-emerald-400"
        >
          <Check aria-hidden="true" className="size-4" />
          {outcome.status === 'done' ? 'Marked done by you' : 'Dismissed by you'}
          {canWrite ? (
            <button
              type="button"
              className="ov-button text-foreground"
              disabled={busy}
              onClick={onUndo}
              aria-label={`Undo: ${item.text}`}
            >
              {busy ? 'Undoing…' : 'Undo'}
            </button>
          ) : null}
        </div>
      );
    case 'skipped':
      return (
        <div role="status" className="text-muted-foreground">
          {outcome.message}
          {outcome.problem === 'superseded' ? ' Refresh to clear it.' : null}
        </div>
      );
    case 'restore_skipped':
      return (
        <div role="status" className="text-amber-900 dark:text-amber-300">
          {outcome.message}
        </div>
      );
    case 'answered':
      return (
        <div
          role="status"
          className="flex items-center gap-2 font-medium text-emerald-700 dark:text-emerald-400"
        >
          <Check aria-hidden="true" className="size-4" />
          Answered “{outcome.answer}”. Sent to the agent.
        </div>
      );
    case 'answer_lost':
      return (
        <div role="status" className="text-muted-foreground">
          {outcome.message}
        </div>
      );
    case 'answer_refused':
      return (
        <div role="status" className="text-red-800 dark:text-red-300">
          {outcome.message}
        </div>
      );
    case 'restored':
      return null;
  }
}

function AnswerPanel({
  item,
  busy,
  canWrite,
  typed,
  onTyped,
  onAnswer
}: {
  item: ActionItem;
  busy: boolean;
  canWrite: boolean;
  typed: string;
  onTyped: (value: string) => void;
  onAnswer: (choice: { optionId?: string; text?: string }) => void;
}) {
  const options = item.options ?? [];
  const answerId = `answer-${item.id}`;
  if (item.answerable === false) {
    return (
      <div className="flex flex-col gap-1.5">
        {options.length > 0 ? (
          <div className="text-muted-foreground">
            Options: {options.map(option => option.label).join(' · ')}
          </div>
        ) : null}
        <div className="text-amber-900 dark:text-amber-300">{item.notAnswerableReason}</div>
      </div>
    );
  }
  if (!canWrite) {
    return options.length > 0 ? (
      <div className="text-muted-foreground">
        Options: {options.map(option => option.label).join(' · ')}. Answer in the chat.
      </div>
    ) : (
      <div className="text-muted-foreground">Answer in the chat.</div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {options.length > 0 ? (
        <div role="group" aria-label="Answer options" className="flex flex-wrap gap-2">
          {options.map(option => (
            <button
              key={option.optionId}
              type="button"
              className="ov-button"
              disabled={busy}
              onClick={() => onAnswer({ optionId: option.optionId })}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}
      {item.allowsFreeText ? (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={event => {
            event.preventDefault();
            const text = typed.trim();
            if (!text) return;
            onAnswer({ text });
            onTyped('');
          }}
        >
          <label htmlFor={answerId} className="sr-only">
            Type your own answer
          </label>
          <input
            id={answerId}
            type="text"
            maxLength={4000}
            value={typed}
            onChange={event => onTyped(event.target.value)}
            placeholder={options.length > 0 ? 'Or type your own answer' : 'Type your answer'}
            className="h-9 min-w-0 flex-[1_1_12rem] rounded-lg border border-border bg-transparent px-2.5"
          />
          <button
            type="submit"
            className="ov-button ov-button-primary"
            disabled={busy || typed.trim() === ''}
          >
            {busy ? 'Sending…' : 'Send answer'}
          </button>
        </form>
      ) : null}
      <div className="text-[11px] text-muted-foreground">
        The agent on this objective is paused until it gets an answer.
      </div>
    </div>
  );
}

function CommandBox({ command }: { command: string }) {
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-background py-1.5 pr-1.5 pl-2.5">
      <code className="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap select-all">
        {command}
      </code>
      <button
        type="button"
        className="ov-button min-h-7 shrink-0"
        onClick={() => {
          const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
          if (!clipboard) {
            setCopied('failed');
            return;
          }
          clipboard.writeText(command).then(
            () => setCopied('copied'),
            () => setCopied('failed')
          );
        }}
      >
        {copied === 'copied' ? 'Copied' : copied === 'failed' ? 'Select to copy' : 'Copy'}
      </button>
    </div>
  );
}
