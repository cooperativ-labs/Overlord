import {
  isQueueEntryLocked,
  type ObjectiveQueueView,
  queueAgentChange,
  type QueueCatalog,
  queueEffortChange,
  type QueueEntry,
  queueEntryHoldText,
  type QueueGroup,
  queueModelChange,
  type QueueSelection,
  type QueueSettings,
  queueSettingsText
} from '@overlord/contract/mcp-render';
import { cn } from '@overlord/presentation/cn';
import { ChevronDown, ChevronUp, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useCallServerTool, useToolResult } from '../../src/bridge/host-bridge.tsx';
import type { ToolOutcome, WidgetError } from '../../src/bridge/result.ts';
import { FullscreenControl } from '../../src/components/FullscreenControl.tsx';
import {
  EmptyState,
  LoadingSkeleton,
  ReadOnlyNotice,
  StatusBanner,
  WidgetErrorView
} from '../../src/components/states.tsx';
import { useClockLabel } from '../../src/missions/MissionCardView.tsx';
import {
  agentOptions,
  canMove,
  catalogFor,
  effortOptions,
  findEntry,
  lockedText,
  type MenuOption,
  modelOptions,
  movedOrder,
  QUEUE_OBJECTIVE_TOOL,
  queueHeading,
  reasoningLabel,
  removeArgs,
  removeConfirmText,
  removeRefusalText,
  RENDER_QUEUE_TOOL,
  REORDER_RUN_QUEUE_TOOL,
  reorderArgs,
  reorderRefusalText,
  rereadArgs,
  type RowNote,
  savedNote,
  settingsRefusalText,
  UPDATE_OBJECTIVE_TOOL,
  updateArgs,
  WRITE_TIMEOUT_MS
} from '../../src/queue/model.ts';

/**
 * `ui://overlord/objective-queue.html` (board 4, ADR 0132): queued objective executions in
 * authoritative order, each row with inline agent, model and thinking menus. A change saves
 * at once with a visible Saving state, then the widget re-reads and shows what the server
 * holds; a refused, stale or timed-out write restores the server's value with the reason and
 * Retry. Dispatched and running rows are locked with the settings their run uses.
 */

type QueueBanner = { tone: 'info' | 'warning' | 'danger'; text: string };

async function withTimeout<T>(call: Promise<ToolOutcome<T>>): Promise<ToolOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ToolOutcome<T>>(resolve => {
    timer = setTimeout(
      () =>
        resolve({
          ok: false,
          error: {
            kind: 'unavailable',
            message: 'Overlord did not answer in time.',
            code: 'write_timeout',
            details: null
          }
        }),
      WRITE_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([call, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function ObjectiveQueue() {
  const result = useToolResult<ObjectiveQueueView>();
  const server = useCallServerTool();
  const clock = useClockLabel();

  const [view, setView] = useState<ObjectiveQueueView | null>(null);
  const [notes, setNotes] = useState<Record<string, RowNote>>({});
  const [pending, setPending] = useState<Record<string, QueueSettings>>({});
  const [removing, setRemoving] = useState<string | null>(null);
  const [busyQueue, setBusyQueue] = useState<string | null>(null);
  const [banners, setBanners] = useState<Record<string, QueueBanner>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<WidgetError | null>(null);
  const [updatedAt, setUpdatedAt] = useState(() => new Date());

  const viewRef = useRef(view);
  viewRef.current = view;
  const savedTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    if (result.status !== 'ready') return;
    const content = result.structuredContent;
    if (content?.kind !== 'objective_queue') return;
    setView(content);
    setUpdatedAt(new Date());
  }, [result]);

  useEffect(() => {
    const timers = savedTimers.current;
    return () => {
      for (const timer of Object.values(timers)) clearTimeout(timer);
    };
  }, []);

  /** Re-reads the same scope; returns the server's view, or null when the read failed. */
  const reread = useCallback(async (): Promise<ObjectiveQueueView | null> => {
    const current = viewRef.current;
    if (!current) return null;
    setLoading(true);
    const outcome = await server.call<ObjectiveQueueView>(RENDER_QUEUE_TOOL, rereadArgs(current));
    setLoading(false);
    if (!outcome.ok || outcome.structuredContent?.kind !== 'objective_queue') {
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
      return null;
    }
    setLoadError(null);
    setView(outcome.structuredContent);
    viewRef.current = outcome.structuredContent;
    setUpdatedAt(new Date());
    return outcome.structuredContent;
  }, [server]);

  const setNote = (objectiveId: string, note: RowNote | null) => {
    const timer = savedTimers.current[objectiveId];
    if (timer) clearTimeout(timer);
    setNotes(current => {
      const next = { ...current };
      if (note) next[objectiveId] = note;
      else delete next[objectiveId];
      return next;
    });
    if (note?.kind === 'saved') {
      savedTimers.current[objectiveId] = setTimeout(() => {
        setNotes(current => {
          if (current[objectiveId]?.kind !== 'saved') return current;
          const next = { ...current };
          delete next[objectiveId];
          return next;
        });
      }, 4000);
    }
  };

  const setBanner = (queueId: string, banner: QueueBanner | null) =>
    setBanners(current => {
      const next = { ...current };
      if (banner) next[queueId] = banner;
      else delete next[queueId];
      return next;
    });

  // ---- settings writes --------------------------------------------------------

  const save = async (
    entry: QueueEntry,
    catalog: QueueCatalog | undefined,
    selection: QueueSelection
  ) => {
    const id = entry.objective.id;
    const label = reasoningLabel(catalog, selection.settings.agent);
    setPending(current => ({ ...current, [id]: selection.settings }));
    setNote(id, { kind: 'saving', text: `Saving…${selection.note ? ` ${selection.note}` : ''}` });
    const outcome = await withTimeout(
      server.call(UPDATE_OBJECTIVE_TOOL, updateArgs(entry, selection.settings))
    );
    const fresh = await reread();
    setPending(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    if (outcome.ok) {
      const found = fresh ? findEntry(fresh, id) : null;
      setNote(id, savedNote(catalog, found?.entry, selection.settings, selection.note));
    } else {
      setNote(id, {
        kind: 'failed',
        text: settingsRefusalText(outcome.error, label),
        retry: selection.settings,
        retryNote: selection.note
      });
    }
  };

  const retry = (objectiveId: string) => {
    const note = notes[objectiveId];
    const current = viewRef.current;
    if (note?.kind !== 'failed' || !current) return;
    const found = findEntry(current, objectiveId);
    if (!found || isQueueEntryLocked(found.entry)) {
      setNote(objectiveId, null);
      return;
    }
    void save(found.entry, catalogFor(current, found.queue), {
      settings: note.retry,
      note: note.retryNote
    });
  };

  // ---- queue writes -----------------------------------------------------------

  const move = async (queue: QueueGroup, index: number, delta: -1 | 1) => {
    const order = movedOrder(queue, index, delta);
    if (!order) return;
    setBusyQueue(queue.queueId);
    setBanner(queue.queueId, null);
    const outcome = await withTimeout(
      server.call(REORDER_RUN_QUEUE_TOOL, reorderArgs(queue, order))
    );
    if (!outcome.ok) {
      setBanner(queue.queueId, { tone: 'warning', text: reorderRefusalText(outcome.error) });
    }
    await reread();
    setBusyQueue(null);
  };

  const remove = async (queue: QueueGroup, entry: QueueEntry) => {
    setBusyQueue(queue.queueId);
    setRemoving(null);
    setBanner(queue.queueId, null);
    const outcome = await withTimeout(server.call(QUEUE_OBJECTIVE_TOOL, removeArgs(entry)));
    setBanner(
      queue.queueId,
      outcome.ok
        ? {
            tone: 'info',
            text: `Removed ${entry.objective.displayId} from the queue. The objective is kept, at the end of ${entry.mission.displayId}.`
          }
        : { tone: 'danger', text: removeRefusalText(outcome.error) }
    );
    await reread();
    setBusyQueue(null);
  };

  // ---- render -------------------------------------------------------------------

  if (result.status === 'waiting') return <LoadingSkeleton label="Loading the queue" rows={4} />;
  if (result.status === 'cancelled') {
    return (
      <EmptyState title="Cancelled" description="The request was cancelled before it finished." />
    );
  }
  if (result.status === 'bridge_failed' || result.status === 'error') {
    return <WidgetErrorView error={result.error} title="Couldn't load the queue" />;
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

  return (
    <section aria-label="Objective queue" className="ov-queue flex flex-col gap-2 p-2">
      <FullscreenControl />
      {!server.supported ? (
        <div className="overflow-hidden rounded-[10px] border border-border">
          <ReadOnlyNotice>
            This app cannot change Overlord from the widget, so settings are shown as text. Ask in
            the chat to change an agent, model or thinking level, or the order.
          </ReadOnlyNotice>
        </div>
      ) : null}
      {loadError ? (
        <div className="overflow-hidden rounded-[10px] border border-border bg-card">
          <WidgetErrorView
            error={loadError}
            title="Couldn't refresh"
            onRetry={() => void reread()}
            retrying={loading}
          />
        </div>
      ) : null}
      {view.queues.length === 0 ? (
        <div className="rounded-[10px] border border-border bg-card">
          <EmptyState
            title="Nothing queued"
            description={`No objective is queued in ${view.scope.label} right now.`}
          />
        </div>
      ) : null}
      {view.queues.map(queue => (
        <QueueCard
          key={queue.queueId}
          view={view}
          queue={queue}
          notes={notes}
          pending={pending}
          removing={removing}
          busy={busyQueue === queue.queueId}
          loading={loading}
          banner={banners[queue.queueId] ?? null}
          canCall={server.supported}
          clockLabel={clock(updatedAt)}
          onRefresh={() => void reread()}
          onDismissBanner={() => setBanner(queue.queueId, null)}
          onSave={(entry, selection) => void save(entry, catalogFor(view, queue), selection)}
          onRetry={retry}
          onMove={(index, delta) => void move(queue, index, delta)}
          onAskRemove={id => setRemoving(id)}
          onCancelRemove={() => setRemoving(null)}
          onRemove={entry => void remove(queue, entry)}
        />
      ))}
      {view.truncated ? (
        <p className="m-0 px-1 text-[11px] text-muted-foreground">
          Some entries are not shown to keep this short. Ask for one project to see all of it.
        </p>
      ) : null}
    </section>
  );
}

function QueueCard({
  view,
  queue,
  notes,
  pending,
  removing,
  busy,
  loading,
  banner,
  canCall,
  clockLabel,
  onRefresh,
  onDismissBanner,
  onSave,
  onRetry,
  onMove,
  onAskRemove,
  onCancelRemove,
  onRemove
}: {
  view: ObjectiveQueueView;
  queue: QueueGroup;
  notes: Record<string, RowNote>;
  pending: Record<string, QueueSettings>;
  removing: string | null;
  busy: boolean;
  loading: boolean;
  banner: QueueBanner | null;
  canCall: boolean;
  clockLabel: string;
  onRefresh: () => void;
  onDismissBanner: () => void;
  onSave: (entry: QueueEntry, selection: QueueSelection) => void;
  onRetry: (objectiveId: string) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onAskRemove: (objectiveId: string) => void;
  onCancelRemove: () => void;
  onRemove: (entry: QueueEntry) => void;
}) {
  const catalog = catalogFor(view, queue);
  const canEdit = canCall && queue.canEditSettings;
  const canManage = canCall && queue.canManageQueue;
  const headingId = `queue-${queue.queueId}`;
  return (
    <div className="overflow-hidden rounded-[10px] border border-border bg-card">
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3 py-2.5">
        <h2 id={headingId} className="m-0 font-display text-[15px] font-semibold">
          Run Queue
        </h2>
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">
          {queueHeading(view, queue)}
        </span>
        {canCall ? (
          <button
            type="button"
            className="inline-flex min-h-7 items-center gap-1 rounded-md px-1 text-[11px] text-muted-foreground hover:text-foreground"
            disabled={loading}
            onClick={onRefresh}
            aria-label="Refresh the queue"
          >
            <RefreshCw
              aria-hidden="true"
              className={cn('size-3.5', loading && 'motion-safe:animate-spin')}
            />
            {clockLabel}
          </button>
        ) : (
          <span className="text-[11px] text-muted-foreground">Updated {clockLabel}</span>
        )}
      </header>

      {canCall && !queue.canEditSettings ? (
        <ReadOnlyNotice>
          You can see this queue but cannot change objective settings here.
        </ReadOnlyNotice>
      ) : null}
      {canCall && queue.canEditSettings && !queue.canManageQueue ? (
        <ReadOnlyNotice>
          You can change settings but cannot reorder or remove entries here.
        </ReadOnlyNotice>
      ) : null}
      {banner ? (
        <StatusBanner tone={banner.tone}>
          {banner.text}{' '}
          <button type="button" className="underline" onClick={onDismissBanner}>
            Dismiss
          </button>
        </StatusBanner>
      ) : null}

      <div
        aria-hidden="true"
        className="ov-queue-head gap-2 pr-2 pb-1 pl-3 text-[10px] font-medium tracking-wide text-muted-foreground uppercase"
      >
        <span className="w-[18px]" />
        <span className="flex-[1_1_196px]">Objective</span>
        <span className="ov-queue-controls">
          <span className="flex-1">Agent</span>
          <span className="flex-1">Model</span>
          <span className="flex-1">Thinking / effort</span>
        </span>
        <span className="w-[84px]" />
      </div>

      <ol aria-labelledby={headingId} className="m-0 list-none p-0">
        {queue.entries.map((entry, index) => (
          <QueueRow
            key={entry.entryId}
            entry={entry}
            catalog={catalog}
            note={notes[entry.objective.id]}
            pendingSettings={pending[entry.objective.id]}
            removing={removing === entry.objective.id}
            busy={busy}
            canEdit={canEdit}
            canManage={canManage}
            canUp={canMove(queue, index, -1)}
            canDown={canMove(queue, index, 1)}
            onSave={selection => onSave(entry, selection)}
            onRetry={() => onRetry(entry.objective.id)}
            onUp={() => onMove(index, -1)}
            onDown={() => onMove(index, 1)}
            onAskRemove={() => onAskRemove(entry.objective.id)}
            onCancelRemove={onCancelRemove}
            onRemove={() => onRemove(entry)}
          />
        ))}
      </ol>
      <div className="border-t border-border px-3 py-2.5 text-[11px] text-muted-foreground">
        Top to bottom is execution order. A change saves at once and applies when that objective is
        dispatched.
      </div>
    </div>
  );
}

const NOTE_TONE = {
  neutral: 'bg-muted text-muted-foreground',
  saved: 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-300',
  danger: 'bg-red-500/10 text-red-800 dark:bg-red-500/16 dark:text-red-300',
  info: 'bg-sky-500/14 text-sky-800 dark:text-sky-300',
  warning: 'bg-amber-500/18 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300'
} as const;

function QueueRow({
  entry,
  catalog,
  note,
  pendingSettings,
  removing,
  busy,
  canEdit,
  canManage,
  canUp,
  canDown,
  onSave,
  onRetry,
  onUp,
  onDown,
  onAskRemove,
  onCancelRemove,
  onRemove
}: {
  entry: QueueEntry;
  catalog: QueueCatalog | undefined;
  note: RowNote | undefined;
  pendingSettings: QueueSettings | undefined;
  removing: boolean;
  busy: boolean;
  canEdit: boolean;
  canManage: boolean;
  canUp: boolean;
  canDown: boolean;
  onSave: (selection: QueueSelection) => void;
  onRetry: () => void;
  onUp: () => void;
  onDown: () => void;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onRemove: () => void;
}) {
  const locked = isQueueEntryLocked(entry);
  const saving = note?.kind === 'saving';
  // A locked row shows the settings its run uses; a saving row shows what is being sent.
  const shown: QueueSettings = locked
    ? (entry.runSettings ?? entry.settings)
    : (pendingSettings ?? entry.settings);
  const title = entry.objective.label;
  const thinking = reasoningLabel(catalog, shown.agent);
  const agents = agentOptions(catalog, shown.agent);
  const models = modelOptions(catalog, shown);
  const efforts = effortOptions(catalog, shown);
  const menusDisabled = locked || saving || !canEdit;

  const line = rowLine(entry, catalog, note, removing, locked);

  return (
    <li className="ov-queue-row border-t border-border">
      <span className="w-[18px] text-right font-mono text-xs text-muted-foreground">
        {entry.position}
      </span>
      <span className="flex min-w-0 flex-[1_1_140px] flex-col gap-px">
        <span className="truncate font-medium" title={title}>
          {title}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          <span className="font-mono">{entry.objective.displayId}</span> · {entry.mission.title}
        </span>
      </span>

      {canEdit ? (
        <span className="ov-queue-controls">
          <Menu
            label={`Agent for ${title}`}
            value={shown.agent ?? ''}
            options={agents}
            disabled={menusDisabled}
            onChange={value => {
              if (!value || value === shown.agent) return;
              onSave(queueAgentChange(catalog, value));
            }}
          />
          <Menu
            label={`Model for ${title}`}
            value={shown.model ?? ''}
            options={
              models.length > 0
                ? models
                : [{ value: '', label: shown.agent ? 'No model' : 'Model' }]
            }
            disabled={menusDisabled || models.length === 0}
            onChange={value => {
              if (value === (shown.model ?? '')) return;
              if (!value) {
                onSave({ settings: { ...shown, model: null }, note: null });
                return;
              }
              onSave(queueModelChange(catalog, shown, value));
            }}
          />
          <Menu
            label={`${thinking} for ${title}`}
            value={shown.reasoningEffort ?? ''}
            options={efforts.length > 0 ? efforts : [{ value: '', label: 'None' }]}
            disabled={menusDisabled || efforts.length === 0}
            onChange={value => {
              if (value === (shown.reasoningEffort ?? '')) return;
              onSave(queueEffortChange(shown, value || null));
            }}
          />
        </span>
      ) : (
        <span className="ov-queue-controls text-xs text-muted-foreground">
          {queueSettingsText(catalog, shown)}
        </span>
      )}

      {canManage ? (
        <span className="ml-auto flex">
          <button
            type="button"
            className="ov-icon-button"
            onClick={onUp}
            disabled={busy || !canUp}
            aria-label={`Move ${title} up`}
          >
            <ChevronUp aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            className="ov-icon-button"
            onClick={onDown}
            disabled={busy || !canDown}
            aria-label={`Move ${title} down`}
          >
            <ChevronDown aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            className="ov-icon-button"
            onClick={onAskRemove}
            disabled={busy || locked || removing}
            aria-label={`Remove ${title} from the queue`}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </span>
      ) : null}

      {line ? (
        <span
          role="status"
          className={cn(
            'ov-queue-note ml-[26px] flex flex-[1_1_100%] flex-wrap items-center gap-x-2 gap-y-1.5 rounded-md px-2 py-1.5 text-xs',
            NOTE_TONE[line.tone]
          )}
        >
          {saving ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          ) : null}
          <span className="flex-[1_1_200px]">{line.text}</span>
          {note?.kind === 'failed' && !removing ? (
            <button
              type="button"
              className="ov-button min-h-7 text-foreground"
              onClick={onRetry}
              disabled={busy}
            >
              Retry
            </button>
          ) : null}
          {removing ? (
            <>
              <button
                type="button"
                className="ov-button min-h-7 text-foreground"
                onClick={onRemove}
                disabled={busy}
              >
                Remove
              </button>
              <button
                type="button"
                className="ov-button min-h-7 text-foreground"
                onClick={onCancelRemove}
              >
                Keep
              </button>
            </>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

/** The one line under a row: the confirmation, the write outcome, the lock, or the hold. */
function rowLine(
  entry: QueueEntry,
  catalog: QueueCatalog | undefined,
  note: RowNote | undefined,
  removing: boolean,
  locked: boolean
): { text: string; tone: keyof typeof NOTE_TONE } | null {
  if (removing) return { text: removeConfirmText(entry), tone: 'neutral' };
  if (note?.kind === 'saving') return { text: note.text, tone: 'neutral' };
  if (note?.kind === 'saved') return { text: note.text, tone: 'saved' };
  if (note?.kind === 'failed') return { text: note.text, tone: 'danger' };
  if (note?.kind === 'race') return { text: note.text, tone: 'info' };
  if (locked) return { text: lockedText(catalog, entry), tone: 'info' };
  const hold = queueEntryHoldText(entry);
  if (hold) return { text: hold, tone: entry.state === 'blocked' ? 'warning' : 'neutral' };
  return null;
}

function Menu({
  label,
  value,
  options,
  disabled,
  onChange
}: {
  label: string;
  value: string;
  options: MenuOption[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <select
      className="ov-select"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={event => onChange(event.target.value)}
    >
      {options.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
