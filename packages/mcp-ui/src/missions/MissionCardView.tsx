import type { StatusType } from '@overlord/contract';
import type { MissionCard, MissionCardsView } from '@overlord/contract/mcp-render';
import { missionCardContextText } from '@overlord/contract/mcp-render';
import { agentDisplayName } from '@overlord/presentation/agent-labels';
import { cn } from '@overlord/presentation/cn';
import { ObjectiveStateIcon } from '@overlord/presentation/objective-state';
import { ChevronDown, ExternalLink, RefreshCw } from 'lucide-react';
import { useCallback, useId, useState } from 'react';

import { useCallServerTool, useHostContext, useOpenLink } from '../bridge/host-bridge.tsx';
import type { WidgetError } from '../bridge/result.ts';
import { StatusBanner, WidgetErrorView } from '../components/states.tsx';

import {
  assignmentText,
  type CardAction,
  cardActions,
  progressLabel,
  progressSegments
} from './model.ts';

/**
 * The Mission Card primitive (board 1): a compact row for lists that expands on tap to its
 * objectives in mission order. Used alone, in search results and in the project sections.
 */

export const RENDER_MISSION_CARDS_TOOL = 'overlord_render_mission_cards';

/** Chip and heading colours by status type; both themes meet 4.5:1 on the card ground. */
export const STATUS_TONE: Record<StatusType, { chip: string; text: string; dot: string }> = {
  review: {
    chip: 'bg-amber-500/18 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
    text: 'text-amber-800 dark:text-amber-300',
    dot: 'bg-amber-500'
  },
  execute: {
    chip: 'bg-blue-500/14 text-blue-800 dark:bg-blue-500/15 dark:text-blue-300',
    text: 'text-blue-800 dark:text-blue-300',
    dot: 'bg-blue-500'
  },
  next: {
    chip: 'bg-indigo-500/14 text-indigo-800 dark:bg-indigo-500/18 dark:text-indigo-300',
    text: 'text-indigo-800 dark:text-indigo-300',
    dot: 'bg-indigo-500'
  },
  draft: {
    chip: 'bg-muted text-muted-foreground',
    text: 'text-muted-foreground',
    dot: 'bg-muted-foreground'
  },
  complete: {
    chip: 'bg-emerald-500/16 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
    text: 'text-emerald-800 dark:text-emerald-300',
    dot: 'bg-emerald-500'
  },
  blocked: {
    chip: 'bg-red-500/10 text-red-800 dark:bg-red-500/16 dark:text-red-300',
    text: 'text-red-800 dark:text-red-300',
    dot: 'bg-red-500'
  },
  cancelled: {
    chip: 'bg-zinc-500/15 text-zinc-700 dark:text-zinc-300',
    text: 'text-zinc-700 dark:text-zinc-300',
    dot: 'bg-zinc-500'
  }
};

const SEGMENT_CLASS = {
  done: 'bg-emerald-600 dark:bg-emerald-400',
  run: 'bg-blue-600 dark:bg-blue-400',
  wait: 'bg-amber-500 dark:bg-amber-400',
  todo: 'bg-muted-foreground/25'
} as const;

const agentName = (agent: string) => agentDisplayName(agent) ?? agent;

/** "09:14" in the host's locale and time zone. */
export function useClockLabel(): (date: Date) => string {
  const { locale, timeZone } = useHostContext();
  return useCallback(
    (date: Date) => {
      try {
        return date.toLocaleTimeString(locale, {
          hour: '2-digit',
          minute: '2-digit',
          ...(timeZone ? { timeZone } : {})
        });
      } catch {
        return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      }
    },
    [locale, timeZone]
  );
}

/** Opens Overlord through the host (`ui/open-link`); the frame cannot navigate itself. */
export function OpenInOverlord({
  url,
  label = 'Open in Overlord',
  className
}: {
  url: string | null;
  label?: string;
  className?: string;
}) {
  const link = useOpenLink();
  const [failed, setFailed] = useState(false);
  if (!url) return null;
  if (!link.supported || failed) {
    return (
      <span className={cn('min-w-0 truncate text-xs text-muted-foreground', className)}>
        {label}: <span className="select-all font-mono">{url}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      className={cn(
        'inline-flex min-h-9 items-center gap-1.5 rounded-md px-1 text-xs font-medium hover:underline',
        className
      )}
      onClick={() => {
        void link.open(url).then(result => {
          if (!result.ok) setFailed(true);
        });
      }}
    >
      {label}
      <ExternalLink aria-hidden="true" className="size-3.5" />
    </button>
  );
}

function ProgressBar({ card }: { card: MissionCard }) {
  const segments = progressSegments(card.objectives);
  return (
    <span role="img" aria-label={progressLabel(card)} className="flex items-center gap-1.5">
      <span className="flex gap-0.5" aria-hidden="true">
        {segments.map((segment, index) => (
          <span key={index} className={cn('h-1 w-2.5 rounded-sm', SEGMENT_CLASS[segment])} />
        ))}
      </span>
      <span className="text-[11px] text-muted-foreground tabular-nums">
        {card.progress.completed}/{card.progress.total}
      </span>
    </span>
  );
}

type Pending = { kind: 'refresh' } | { kind: 'launch'; confirming: boolean; running: boolean };

export function MissionCardView({
  card,
  now,
  onCardChange,
  defaultExpanded = false,
  updatedAt
}: {
  card: MissionCard;
  now: Date;
  /** Called with the server's fresh card after a refresh or an action. */
  onCardChange: (card: MissionCard) => void;
  defaultExpanded?: boolean;
  /** When this card's data was read. */
  updatedAt: Date;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<{ title: string; error: WidgetError } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const server = useCallServerTool();
  const link = useOpenLink();
  const clock = useClockLabel();
  const panelId = useId();
  const tone = STATUS_TONE[card.status.type] ?? STATUS_TONE.draft;
  const waiting = card.context.kind === 'waiting_on_you';
  const contextText = missionCardContextText(card, now, agentName);

  const refresh = useCallback(async (): Promise<boolean> => {
    setPending({ kind: 'refresh' });
    const outcome = await server.call<MissionCardsView>(RENDER_MISSION_CARDS_TOOL, {
      missionIds: [card.id]
    });
    setPending(null);
    if (!outcome.ok) {
      setError({ title: "Couldn't refresh this mission", error: outcome.error });
      return false;
    }
    const fresh = outcome.structuredContent?.cards?.[0];
    if (!fresh) {
      setError({
        title: "Couldn't refresh this mission",
        error: {
          kind: 'failed',
          message: outcome.structuredContent?.missing?.[0]?.reason ?? 'It could not be read.',
          code: null,
          details: null
        }
      });
      return false;
    }
    setError(null);
    onCardChange(fresh);
    return true;
  }, [card.id, onCardChange, server]);

  const launch = useCallback(
    async (action: Extract<CardAction, { kind: 'launch' }>) => {
      setPending({ kind: 'launch', confirming: false, running: true });
      const outcome = await server.call('overlord_launch_objective', {
        objectiveId: action.objective.id,
        agent: action.objective.agent
      });
      setPending(null);
      if (!outcome.ok) {
        setError({ title: `Couldn't launch ${action.objective.key}`, error: outcome.error });
        return;
      }
      setNotice(`Launch requested for ${action.objective.key}.`);
      await refresh();
    },
    [refresh, server]
  );

  const actions = cardActions(card);
  const launchAction = actions.find(
    (action): action is Extract<CardAction, { kind: 'launch' }> => action.kind === 'launch'
  );

  return (
    <article className="overflow-hidden rounded-md border border-border bg-card">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded(value => !value)}
        className="flex min-h-13 w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-left hover:bg-muted/40"
      >
        <span className="flex min-w-0 flex-[1_1_15rem] flex-col gap-0.5">
          <span className="truncate font-medium">{card.title}</span>
          <span className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
            <span className="shrink-0 font-mono">{card.displayId}</span>
            <span
              className={cn(
                'inline-flex h-4.5 shrink-0 items-center rounded-full px-1.5 font-medium whitespace-nowrap',
                tone.chip
              )}
            >
              {card.status.name}
            </span>
            <span
              className={cn(
                'min-w-0 truncate',
                waiting && 'font-medium text-amber-800 dark:text-amber-300'
              )}
            >
              {contextText}
            </span>
          </span>
        </span>
        <span className="ml-auto flex items-center gap-2.5">
          {(card.forYou ?? 0) > 0 ? (
            <span className="inline-flex h-5 items-center rounded-full bg-sky-500/14 px-2 text-[11px] font-semibold text-sky-800 dark:text-sky-300">
              {card.forYou} for you
            </span>
          ) : null}
          <ProgressBar card={card} />
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform',
              expanded && 'rotate-180'
            )}
          />
        </span>
      </button>
      {expanded ? (
        <div id={panelId} className="border-t border-border">
          {card.objectives.length === 0 ? (
            <p className="m-0 px-3 py-3 text-[13px] text-muted-foreground">
              This mission has no objectives yet.
            </p>
          ) : (
            <ol className="m-0 flex list-none flex-col p-0 py-1">
              {card.objectives.map(objective => {
                const running =
                  objective.state === 'executing' || objective.state === 'pending_delivery';
                const done = objective.state === 'complete';
                const asking = (objective.openQuestions ?? 0) > 0;
                return (
                  <li
                    key={objective.id}
                    className={cn(
                      'flex min-h-9 flex-wrap items-center gap-x-2.5 gap-y-0.5 px-3 py-1',
                      running && 'bg-emerald-500/10'
                    )}
                  >
                    <ObjectiveStateIcon state={objective.state} blocked={asking && !done} />
                    <span
                      className={cn(
                        'min-w-0 flex-[1_1_12rem] text-[13px]',
                        done && 'text-muted-foreground',
                        running && 'font-medium'
                      )}
                    >
                      {objective.label}
                    </span>
                    {objective.queue && !done ? (
                      <span className="inline-flex h-4.5 items-center rounded-full bg-emerald-500/14 px-1.5 text-[11px] font-medium text-emerald-800 dark:text-emerald-300">
                        Queued · {objective.queue.position}
                      </span>
                    ) : null}
                    <span className="text-[11px] text-muted-foreground">
                      {assignmentText(objective, agentName)}
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {objective.key}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
          {notice ? <StatusBanner tone="info">{notice}</StatusBanner> : null}
          {error ? (
            <WidgetErrorView
              error={error.error}
              title={error.title}
              onRetry={() => void refresh()}
              retrying={pending?.kind === 'refresh'}
            />
          ) : null}
          {pending?.kind === 'launch' && pending.confirming && launchAction ? (
            <div
              role="group"
              aria-label="Confirm launch"
              className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/50 px-3 py-2 text-[13px]"
            >
              <span className="min-w-0 flex-1">
                Launch {launchAction.objective.key} with {agentName(launchAction.objective.agent)}?
              </span>
              <button
                type="button"
                className="ov-button ov-button-primary"
                onClick={() => void launch(launchAction)}
              >
                Launch
              </button>
              <button type="button" className="ov-button" onClick={() => setPending(null)}>
                Cancel
              </button>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/50 px-3 py-2">
            {actions.map(action =>
              action.kind === 'launch' ? (
                server.supported ? (
                  <button
                    key={action.kind}
                    type="button"
                    className="ov-button"
                    disabled={pending !== null}
                    onClick={() => setPending({ kind: 'launch', confirming: true, running: false })}
                  >
                    {pending?.kind === 'launch' && pending.running ? 'Launching…' : action.label}
                  </button>
                ) : null
              ) : link.supported && card.url ? (
                <button
                  key={action.kind}
                  type="button"
                  className={cn('ov-button', action.kind === 'review' && 'ov-button-primary')}
                  onClick={() => void link.open(card.url!)}
                >
                  {action.label}
                </button>
              ) : null
            )}
            <span className="flex-1" />
            {server.supported ? (
              <button
                type="button"
                aria-label={`Refresh ${card.displayId}`}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                disabled={pending !== null}
                onClick={() => {
                  setNotice(null);
                  void refresh();
                }}
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn(
                    'size-3.5',
                    pending?.kind === 'refresh' && 'motion-safe:animate-spin'
                  )}
                />
                Updated {clock(updatedAt)}
              </button>
            ) : (
              <span className="text-[11px] text-muted-foreground">Updated {clock(updatedAt)}</span>
            )}
            <OpenInOverlord url={card.url} />
          </div>
        </div>
      ) : null}
    </article>
  );
}
