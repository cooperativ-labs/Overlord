import type { MissionCard, MissionCardsView } from '@overlord/contract/mcp-render';
import { useCallback, useEffect, useState } from 'react';

import { useToolResult } from '../../src/bridge/host-bridge.tsx';
import { EmptyState, LoadingSkeleton, WidgetErrorView } from '../../src/components/states.tsx';
import { MissionCardView } from '../../src/missions/MissionCardView.tsx';
import { useNow } from '../../src/missions/use-now.ts';

/**
 * `ui://overlord/mission-cards.html` (board 1): one mission, an explicit set, or what a
 * search found. A single card opens expanded; a list starts compact.
 */
export function MissionCards() {
  const result = useToolResult<MissionCardsView>();
  const now = useNow();
  const [cards, setCards] = useState<MissionCard[] | null>(null);
  const [readAt, setReadAt] = useState<Record<string, Date>>({});

  useEffect(() => {
    if (result.status !== 'ready') return;
    const view = result.structuredContent;
    const next = view?.kind === 'mission_cards' ? view.cards : [];
    setCards(next);
    const at = new Date();
    setReadAt(Object.fromEntries(next.map(card => [card.id, at])));
  }, [result]);

  const onCardChange = useCallback((fresh: MissionCard) => {
    setCards(current => current?.map(card => (card.id === fresh.id ? fresh : card)) ?? null);
    setReadAt(current => ({ ...current, [fresh.id]: new Date() }));
  }, []);

  if (result.status === 'waiting') return <LoadingSkeleton label="Loading missions" rows={2} />;
  if (result.status === 'cancelled') {
    return (
      <EmptyState title="Cancelled" description="The request was cancelled before it finished." />
    );
  }
  if (result.status === 'bridge_failed' || result.status === 'error') {
    return <WidgetErrorView error={result.error} title="Couldn't load missions" />;
  }

  const view = result.structuredContent;
  if (!view || view.kind !== 'mission_cards') {
    return (
      <EmptyState
        title="Nothing to show"
        description={
          result.text ? <span className="whitespace-pre-wrap">{result.text}</span> : null
        }
      />
    );
  }
  const shown = cards ?? view.cards;

  return (
    <section aria-label="Missions" className="flex flex-col gap-2 p-2">
      {view.source === 'search' ? (
        <header className="flex flex-wrap items-baseline gap-x-2 px-1 text-[13px]">
          <span className="font-semibold">Missions for “{view.query}”</span>
          <span className="text-muted-foreground">
            {view.totalMatched !== null && view.totalMatched > shown.length
              ? `${shown.length} of ${view.totalMatched} matches`
              : `${shown.length} match${shown.length === 1 ? '' : 'es'}`}
          </span>
        </header>
      ) : null}
      {shown.length === 0 ? (
        <EmptyState
          title="No missions to show"
          description={
            view.source === 'search'
              ? 'Nothing matched. Try other words, or another project.'
              : 'None of these missions could be read.'
          }
        />
      ) : (
        shown.map(card => (
          <MissionCardView
            key={card.id}
            card={card}
            now={now}
            defaultExpanded={shown.length === 1}
            onCardChange={onCardChange}
            updatedAt={readAt[card.id] ?? now}
          />
        ))
      )}
      {view.missing.length > 0 ? (
        <ul className="m-0 list-none px-1 text-[11px] text-muted-foreground">
          {view.missing.map(entry => (
            <li key={entry.ref}>
              <span className="font-mono">{entry.ref}</span>: {entry.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
