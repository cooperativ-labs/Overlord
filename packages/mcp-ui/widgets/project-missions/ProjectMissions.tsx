import {
  type MissionCard,
  PROJECT_REVIEW_PREVIEW_LIMIT,
  type ProjectMissionSection,
  type ProjectMissionsView
} from '@overlord/contract/mcp-render';
import { cn } from '@overlord/presentation/cn';
import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { useCallServerTool, useToolInput, useToolResult } from '../../src/bridge/host-bridge.tsx';
import type { WidgetError } from '../../src/bridge/result.ts';
import { FullscreenControl } from '../../src/components/FullscreenControl.tsx';
import { EmptyState, LoadingSkeleton, WidgetErrorView } from '../../src/components/states.tsx';
import {
  MissionCardView,
  OpenInOverlord,
  STATUS_TONE,
  useClockLabel
} from '../../src/missions/MissionCardView.tsx';
import {
  emptySectionText,
  excludedText,
  mergeSectionPage,
  missionsInView,
  replaceCard,
  sectionCount,
  sectionTitle
} from '../../src/missions/model.ts';
import { useNow } from '../../src/missions/use-now.ts';

export const RENDER_PROJECT_MISSIONS_TOOL = 'overlord_render_project_missions';
const PAGE_SIZE = 25;

/**
 * `ui://overlord/project-missions.html` (board 2): one project stacked by what needs
 * attention — review, then execute, then next — each with its full total. Show more pages
 * a section through the server; nothing is dropped silently.
 */
export function ProjectMissions() {
  const result = useToolResult<ProjectMissionsView>();
  const input = useToolInput();
  const server = useCallServerTool();
  const now = useNow();
  const clock = useClockLabel();
  const [view, setView] = useState<ProjectMissionsView | null>(null);
  const [updatedAt, setUpdatedAt] = useState(() => new Date());
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<WidgetError | null>(null);

  useEffect(() => {
    if (result.status !== 'ready') return;
    const content = result.structuredContent;
    setView(content?.kind === 'project_missions' ? content : null);
    setUpdatedAt(new Date());
  }, [result]);

  const refresh = useCallback(async () => {
    if (!view) return;
    setRefreshing(true);
    const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId : undefined;
    const outcome = await server.call<ProjectMissionsView>(RENDER_PROJECT_MISSIONS_TOOL, {
      projectId: view.project.id,
      ...(workspaceId ? { workspaceId } : {})
    });
    setRefreshing(false);
    if (!outcome.ok || outcome.structuredContent?.kind !== 'project_missions') {
      setRefreshError(
        outcome.ok
          ? {
              kind: 'failed',
              message: outcome.text || 'No missions came back.',
              code: null,
              details: null
            }
          : outcome.error
      );
      return;
    }
    setRefreshError(null);
    setView(outcome.structuredContent);
    setUpdatedAt(new Date());
  }, [input, server, view]);

  const onCardChange = useCallback((card: MissionCard) => {
    setView(current =>
      current ? { ...current, sections: replaceCard(current.sections, card) } : current
    );
  }, []);

  if (result.status === 'waiting')
    return <LoadingSkeleton label="Loading project missions" rows={4} />;
  if (result.status === 'cancelled') {
    return (
      <EmptyState title="Cancelled" description="The request was cancelled before it finished." />
    );
  }
  if (result.status === 'bridge_failed' || result.status === 'error') {
    return <WidgetErrorView error={result.error} title="Couldn't load this project" />;
  }
  if (!view) {
    // A project_selection_required answer or another non-view result: show its text.
    return (
      <EmptyState
        title="Which project?"
        description={
          result.text ? <span className="whitespace-pre-wrap">{result.text}</span> : null
        }
      />
    );
  }

  const inView = missionsInView(view);
  const footer = excludedText(view.excluded);

  return (
    <section aria-label={`${view.project.name} missions`} className="flex flex-col gap-3 p-2">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
        <div className="flex min-w-0 flex-[1_1_12rem] flex-col">
          <h1 className="m-0 truncate text-[15px] font-semibold">{view.project.name}</h1>
          <span className="text-[11px] text-muted-foreground">
            {inView} mission{inView === 1 ? '' : 's'} in view
          </span>
        </div>
        {server.supported ? (
          <button
            type="button"
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            disabled={refreshing}
            onClick={() => void refresh()}
            aria-label="Refresh project missions"
          >
            <RefreshCw
              aria-hidden="true"
              className={cn('size-3.5', refreshing && 'motion-safe:animate-spin')}
            />
            Updated {clock(updatedAt)}
          </button>
        ) : null}
        <OpenInOverlord url={view.project.url} label="Open board" />
        <FullscreenControl />
      </header>
      {refreshError ? (
        <WidgetErrorView
          error={refreshError}
          title="Couldn't refresh"
          onRetry={() => void refresh()}
          retrying={refreshing}
        />
      ) : null}
      {view.sections.map(section => (
        <SectionView
          key={section.key}
          section={section}
          projectId={view.project.id}
          now={now}
          updatedAt={updatedAt}
          onCardChange={onCardChange}
          onPage={page => setView(current => (current ? mergeSectionPage(current, page) : current))}
        />
      ))}
      {footer ? <p className="m-0 px-1 text-[11px] text-muted-foreground">{footer}</p> : null}
    </section>
  );
}

function SectionView({
  section,
  projectId,
  now,
  updatedAt,
  onCardChange,
  onPage
}: {
  section: ProjectMissionSection;
  projectId: string;
  now: Date;
  updatedAt: Date;
  onCardChange: (card: MissionCard) => void;
  onPage: (page: ProjectMissionsView) => void;
}) {
  const server = useCallServerTool();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<WidgetError | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const tone = STATUS_TONE[section.key];
  const headingId = `section-${section.key}`;

  const visible =
    collapsed && section.key === 'review'
      ? section.missions.slice(0, PROJECT_REVIEW_PREVIEW_LIMIT)
      : section.missions;
  const hidden = section.total - visible.length;

  const showMore = useCallback(async () => {
    if (collapsed) {
      setCollapsed(false);
      return;
    }
    if (section.nextOffset === null) return;
    setLoading(true);
    const outcome = await server.call<ProjectMissionsView>(RENDER_PROJECT_MISSIONS_TOOL, {
      projectId,
      section: section.key,
      offset: section.nextOffset,
      limit: PAGE_SIZE
    });
    setLoading(false);
    if (!outcome.ok || outcome.structuredContent?.kind !== 'project_missions') {
      setError(
        outcome.ok
          ? {
              kind: 'failed',
              message: outcome.text || 'No missions came back.',
              code: null,
              details: null
            }
          : outcome.error
      );
      return;
    }
    setError(null);
    onPage(outcome.structuredContent);
  }, [collapsed, onPage, projectId, section.key, section.nextOffset, server]);

  const canCollapse =
    section.key === 'review' &&
    !collapsed &&
    section.missions.length > PROJECT_REVIEW_PREVIEW_LIMIT;
  const canShowMore =
    hidden > 0 && (collapsed || (server.supported && section.nextOffset !== null));
  const moreCount = collapsed
    ? section.missions.length - visible.length
    : Math.min(section.total - section.missions.length, PAGE_SIZE);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1.5">
      <h2
        id={headingId}
        className="m-0 flex flex-wrap items-center gap-x-2 px-1 text-[11px] font-semibold tracking-wide uppercase"
      >
        <span aria-hidden="true" className={cn('size-2 rounded-full', tone.dot)} />
        <span className={tone.text}>{sectionTitle(section)}</span>
        <span className="text-muted-foreground tabular-nums">
          {collapsed ? `${visible.length} of ${section.total}` : sectionCount(section)}
        </span>
        <span className="font-normal tracking-normal text-muted-foreground normal-case">
          {section.order}
        </span>
      </h2>
      {section.total === 0 ? (
        <p className="m-0 rounded-md border border-dashed border-border px-3 py-3 text-[13px] text-muted-foreground">
          {emptySectionText(section)}
        </p>
      ) : (
        visible.map(card => (
          <MissionCardView
            key={card.id}
            card={card}
            now={now}
            updatedAt={updatedAt}
            onCardChange={onCardChange}
          />
        ))
      )}
      {error ? (
        <WidgetErrorView
          error={error}
          title={`Couldn't load more in ${sectionTitle(section)}`}
          onRetry={() => void showMore()}
          retrying={loading}
        />
      ) : null}
      {canShowMore ? (
        <button
          type="button"
          className="ov-button min-h-11 w-full justify-center"
          disabled={loading}
          onClick={() => void showMore()}
        >
          {loading
            ? 'Loading…'
            : // Status names are the project's own ("In Review"), so no preposition is added.
              `Show ${moreCount} more · ${sectionTitle(section)}`}
        </button>
      ) : canCollapse ? (
        <button
          type="button"
          className="ov-button min-h-11 w-full justify-center"
          onClick={() => setCollapsed(true)}
        >
          Show the latest {PROJECT_REVIEW_PREVIEW_LIMIT} only
        </button>
      ) : hidden > 0 ? (
        <p className="m-0 px-1 text-[11px] text-muted-foreground">
          {hidden} more not shown. Open the board to see them.
        </p>
      ) : null}
    </section>
  );
}
